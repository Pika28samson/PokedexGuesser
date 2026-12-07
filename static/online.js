(() => {
  "use strict";

  const Room = window.PokedexRooms;
  const Peer = window.PokedexPeer;
  const drawing = $("avatarCanvas");
  const ink = drawing.getContext("2d");
  let pen;
  let pendingProfiles;
  const links = new Set();
  let authority;
  let guest;
  let signaller;
  let pendingRequest;
  let requestId = 0;
  let seat;
  let room;
  let entering;
  let sending = false;
  let preparing;
  let shownRound;
  let shownPhase;
  let roomEpoch = 0;
  const answerFields = ["classicAnswer", "shinyAnswer", "questionAnswer", "nameAnswer", "submitAnswer"];
  const isHost = () => Boolean(room && room.host === room.me);
  const currentScreen = () => document.querySelector(".screen.active")?.id;

  function clearDrawing() {
    ink.clearRect(0, 0, drawing.width, drawing.height);
    pen = undefined;
  }

  function point(event) {
    const box = drawing.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) * drawing.width / box.width,
      y: (event.clientY - box.top) * drawing.height / box.height
    };
  }

  function drawStroke(from, to) {
    const size = Number($("avatarSize").value);
    const colour = $("avatarColour").value;
    ink.beginPath();
    if (from.x === to.x && from.y === to.y) {
      ink.fillStyle = colour;
      ink.arc(from.x, from.y, size / 2, 0, Math.PI * 2);
      ink.fill();
    } else {
      ink.strokeStyle = colour;
      ink.lineWidth = size;
      ink.lineCap = "round";
      ink.moveTo(from.x, from.y);
      ink.lineTo(to.x, to.y);
      ink.stroke();
    }
  }

  drawing.addEventListener("pointerdown", event => {
    if (pen || event.button !== 0) return;
    const at = point(event);
    drawing.setPointerCapture(event.pointerId);
    pen = { id: event.pointerId, at };
    drawStroke(at, at);
  });
  drawing.addEventListener("pointermove", event => {
    if (pen?.id !== event.pointerId) return;
    const at = point(event);
    drawStroke(pen.at, at);
    pen.at = at;
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
    drawing.addEventListener(name, event => { if (pen?.id === event.pointerId) pen = undefined; });
  }
  $("avatarClear").addEventListener("click", clearDrawing);

  function profile() {
    const thumbnail = document.createElement("canvas");
    thumbnail.width = thumbnail.height = 64;
    thumbnail.getContext("2d").drawImage(drawing, 0, 0, 64, 64);
    const name = $("lobbyName").value.trim() || room.players.find(player => player.id === room.me)?.name;
    return { name, avatar: thumbnail.toDataURL("image/png") };
  }

  function avatarMarkup(player) {
    return Room.isAvatar(player?.avatar) ? `<img class="player-avatar" src="${player.avatar}" alt="">` : "";
  }

  function status(message = "") {
    $("onlineStatus").textContent = message;
    $("onlineStatus").classList.toggle("hide", !message);
  }

  function setRoomUI(active) {
    for (const id of ["localPlayerCount", "playerNames"]) $(id).classList.toggle("hide", active);
    $("setupBack").textContent = active ? "Leave room" : "Back";
    $("homeBtn").textContent = active ? "Leave game" : "Main menu";
    $("leaveOnlineResult").classList.toggle("hide", !active);
    $("leaderboardBack").classList.remove("hide");
  }

  function disconnect(message) {
    roomEpoch += 1;
    clearProfileRequest();
    const previousPeer = signaller;
    guest = authority = signaller = undefined;
    cancelRequest("The room closed.");
    const previousLinks = [...links];
    links.clear();
    previousLinks.forEach(link => { clearTimeout(link.timer); link.pipe.close(); });
    previousPeer?.destroy();
    seat = room = game = shownPhase = shownRound = preparing = undefined;
    sending = false;
    $("enterOnline").disabled = false;
    $("onlineEntryStatus").textContent = "";
    $("onlineEntry").classList.remove("hide");
    setRoomUI(false);
    for (const id of ["playAgain", "anotherMode"]) $(id).classList.remove("hide");
    screen("onlineScreen");
    status(message);
  }

  function receive(state) {
    if (!state || (room && state.revision <= room.revision)) return;
    if (state.phase === "closed") return disconnect("The host closed the room.");
    const changed = shownPhase !== state.phase;
    room = state;
    shownPhase = state.phase;
    const host = isHost();
    if (room.phase === "lobby") {
      if (changed) {
        clearDrawing();
        $("lobbyName").value = room.players.find(player => player.id === room.me)?.name || "";
        screen("lobbyScreen");
      }
      $("roomCode").textContent = room.code;
      $("startOnline").classList.toggle("hide", !host);
      $("copyRoomCode").classList.toggle("hide", !host);
      $("roomPlayers").replaceChildren(...room.players.map(player => {
        const line = document.createElement("li");
        const role = player.id === room.host ? "Host" : "Player";
        line.innerHTML = `${avatarMarkup(player)}<strong>${escapeHtml(player.name)}</strong>
          <span class="room-player-role">${role}${player.id === room.me ? " · You" : ""}</span>`;
        return line;
      }));
    } else if (["setup", "modes", "preparing"].includes(room.phase)) {
      game = undefined;
      if (!host) {
        if (currentScreen() !== "leaderboardScreen") screen("leaderboardScreen");
        $("leaderboardBack").classList.add("hide");
        status(room.phase === "setup" ? "Waiting for the host to finish setup."
          : room.phase === "modes" ? "Waiting for the host to choose a mode." : "Preparing the next question…");
        standings();
        return;
      }
      if (room.phase === "setup" && changed) {
        if (room.settings) {
          $("startingLives").value = room.settings.lives;
          $("roundLimit").value = room.settings.rounds;
        }
        screen("setupScreen");
      }
      if (room.phase === "modes") {
        if (changed) {
          screen("modesScreen");
          $("leaderboardButton").classList.remove("hide");
        }
        if (currentScreen() === "leaderboardScreen") standings();
      }
      if (room.phase === "preparing") {
        if (changed) {
          $("nextRound").classList.add("hide");
          status("Preparing the next clue…");
        }
        prepareClue();
      }
      return;
    }
    if (room.phase === "guessing" || room.phase === "reveal") {
      if (changed) status();
      showRound(changed);
    }
    if (room.phase === "finished") showFinal();
  }

  function publish() {
    if (!authority) return;
    const current = authority;
    const failed = [];
    for (const link of links) {
      if (!link.member || !link.pipe) continue;
      try {
        link.pipe.send({ type: "state", state: Room.snapshot(current.room, link.member) });
      } catch {
        failed.push(link);
      }
    }
    receive(Room.snapshot(current.room, current.player));
    failed.forEach(link => link.pipe.close());
  }

  function cancelRequest(reason) {
    if (!pendingRequest) return;
    const request = pendingRequest;
    pendingRequest = undefined;
    clearTimeout(request.timer);
    if (reason) request.reject(new Error(reason));
    else request.resolve();
  }

  async function action(name, details = {}) {
    if (!seat || sending) return false;
    const epoch = roomEpoch;
    sending = true;
    try {
      const payload = { action: name, ...details };
      status();
      if (authority) {
        Room.act(authority.room, authority.player, payload);
        publish();
      } else {
        const id = ++requestId;
        await new Promise((resolve, reject) => {
          pendingRequest = { id, resolve, reject, timer: setTimeout(() => cancelRequest("The host did not respond. Try again."), 12_000) };
          try {
            guest.pipe.send({ type: "action", id, payload });
          } catch (error) {
            cancelRequest(error.message);
          }
        });
      }
      if (epoch === roomEpoch && name === "name") status("Profile saved.");
      return true;
    } catch (error) {
      if (epoch === roomEpoch) status(error.message || "The update could not be sent.");
      return false;
    } finally {
      if (epoch === roomEpoch) sending = false;
    }
  }

  function dropLink(link) {
    clearTimeout(link.timer);
    if (!links.delete(link)) return;
    if (authority && link.member && authority.room.phase !== "closed") {
      if (!link.member.departed && authority.room.players.includes(link.member)) Room.removePlayer(authority.room, link.member);
      publish();
    }
    if (pendingProfiles?.peers.delete(link)) finishProfileRequest();
  }

  function clearProfileRequest() {
    clearTimeout(pendingProfiles?.timer);
    pendingProfiles = undefined;
    $("startOnline").disabled = false;
  }

  function finishProfileRequest() {
    if (!pendingProfiles || pendingProfiles.peers.size) return;
    const details = pendingProfiles.host;
    clearProfileRequest();
    action("lock", details);
  }

  function startWithProfiles() {
    if (!isHost() || room.phase !== "lobby" || pendingProfiles || sending || !$("onlineRename").reportValidity()) return;
    const request = { id: ++requestId, peers: new Set([...links].filter(link => link.member)), host: profile() };
    pendingProfiles = request;
    $("startOnline").disabled = true;
    status("Saving everyone’s profile…");
    request.timer = setTimeout(() => {
      clearProfileRequest();
      status("A player’s profile did not arrive. Try starting again.");
    }, 6000);
    for (const link of request.peers) {
      try {
        link.pipe.send({ type: "profile-request", id: request.id });
      } catch {
        link.pipe.close();
      }
    }
    finishProfileRequest();
  }

  function receiveGuest(link, message) {
    if (!authority || !links.has(link)) return;
    try {
      if (message.type === "join" && !link.member) {
        Room.requirePhase(authority.room, "lobby");
        if (pendingProfiles) Room.problem(409, "The game is starting. Try again if the room stays open.");
        if (authority.room.players.length >= 4) Room.problem(409, "This room is full.");
        link.member = Room.join(authority.room, Room.playerName(message.name));
        clearTimeout(link.timer);
        publish();
        status(`${link.member.name} joined.`);
      } else if (message.type === "profile" && pendingProfiles?.id === message.id && pendingProfiles.peers.has(link)) {
        Room.act(authority.room, link.member, { action: "name", name: message.profile?.name, avatar: message.profile?.avatar });
        pendingProfiles.peers.delete(link);
        finishProfileRequest();
      } else if (message.type === "action" && link.member && Number.isSafeInteger(message.id)) {
        if (!message.payload || typeof message.payload !== "object") Room.problem(400, "Invalid room action.");
        Room.act(authority.room, link.member, message.payload);
        link.pipe.send({ type: "ack", id: message.id });
        if (message.payload.action === "leave") {
          links.delete(link);
          setTimeout(() => link.pipe.close(), 400);
        }
        publish();
      }
    } catch (error) {
      try {
        link.pipe.send({ type: "error", id: message.id, text: error.status ? error.message : "The host could not process that update." });
      } catch {
        link.pipe.close();
      }
    }
  }

  function acceptConnection(connection) {
    if (!authority || connection.label !== "pokedex-room-v2") {
      connection.close();
      return;
    }
    acceptLink(handlers => Peer.transport(connection, handlers));
  }

  function acceptLink(makePipe) {
    const reason = authority.room.phase !== "lobby" ? "This game has already started."
      : links.size >= 3 ? "This room is full." : "";
    if (reason) {
      const timer = setTimeout(() => pipe.close(), 5000);
      const pipe = makePipe({
        open() {
          try { pipe.send({ type: "error", text: reason }); } catch { pipe.close(); }
        },
        close() { clearTimeout(timer); },
        message() {}
      });
      return;
    }
    const link = {};
    link.pipe = makePipe({
      open() {},
      close: () => dropLink(link),
      message: message => receiveGuest(link, message)
    });
    links.add(link);
    link.timer = setTimeout(() => link.pipe.close(), 35_000);
  }

  async function hostRoom(name, epoch) {
    for (let attempt = 0; attempt < 4 && epoch === roomEpoch; attempt += 1) {
      const created = Room.createRoom(name);
      let peer;
      try {
        peer = await Peer.open(Peer.roomId(created.room.code));
      } catch (error) {
        if (error.type === "unavailable-id") continue;
        throw error;
      }
      if (epoch !== roomEpoch) {
        peer.destroy();
        return;
      }
      signaller = peer;
      authority = created;
      seat = { host: true };
      peer.on("connection", acceptConnection);
      peer.on("disconnected", () => {
        if (signaller === peer && !peer.destroyed) peer.reconnect();
      });
      peer.on("error", () => {
        if (signaller === peer) status("New players may be unable to join while the signalling service reconnects.");
      });
      peer.on("close", () => {
        if (signaller === peer) disconnect("The room connection closed.");
      });
      setRoomUI(true);
      publish();
      return;
    }
    if (epoch === roomEpoch) throw new Error("Could not reserve a room code. Try again.");
  }

  function cancelEntry() {
    if (seat) return;
    roomEpoch += 1;
    guest?.fail("Connection cancelled.");
    $("enterOnline").disabled = false;
    $("onlineEntryStatus").textContent = "";
  }

  async function joinPeer(name, code, epoch) {
    if (!/^[0-9]{6}$/.test(code)) throw new Error("Enter the six-digit room code.");
    $("onlineEntryStatus").textContent = "Contacting the room service…";
    const peer = await Peer.open();
    if (epoch !== roomEpoch) {
      peer.destroy();
      return;
    }
    signaller = peer;
    $("onlineEntryStatus").textContent = "Connecting to the host’s browser…";
    await joinTransport(name, code, (handlers, fail) => {
      peer.on("error", error => {
        if (error.type === "peer-unavailable") fail("Room not found. Check the code and try again.");
        else fail("Could not connect to the room. Try again.");
      });
      const connection = peer.connect(Peer.roomId(code), { label: "pokedex-room-v2", reliable: true });
      if (!connection) throw new Error("Could not start the connection. Try again.");
      return Peer.transport(connection, handlers);
    }, () => {
      if (signaller === peer) signaller = undefined;
      peer.destroy();
    });
  }

  function joinTransport(name, code, makePipe, closeTransport) {
    return new Promise((resolve, reject) => {
      const link = { code, fail };
      guest = link;
      let timer = setTimeout(() => fail("Could not establish a connection to the host."), 25_000);
      function fail(text) {
        if (guest !== link || seat) return;
        guest = undefined;
        clearTimeout(timer);
        link.pipe?.close();
        closeTransport();
        reject(new Error(text));
      }
      const handlers = {
        open() {
          if (guest !== link) return;
          clearTimeout(timer);
          $("onlineEntryStatus").textContent = "Connected. Loading the room…";
          timer = setTimeout(() => fail("The host’s browser did not send a room update."), 10_000);
          try { link.pipe.send({ type: "join", name }); } catch (error) { fail(error.message); }
        },
        close(reason) {
          if (guest !== link) return;
          if (seat) disconnect(reason || "The host disconnected.");
          else fail(reason || "Could not connect to the room.");
        },
        message(message) {
          if (guest !== link) return;
          if (message.type === "profile-request" && room?.phase === "lobby") {
            try { link.pipe.send({ type: "profile", id: message.id, profile: profile() }); }
            catch { status("Could not send your profile."); }
          } else if (message.type === "ack" && pendingRequest?.id === message.id) {
            cancelRequest();
          } else if (message.type === "error") {
            if (!seat) fail(message.text);
            else if (pendingRequest?.id === message.id) cancelRequest(message.text);
          } else if (message.type === "state" && message.state?.code === code) {
            if (!seat) {
              clearTimeout(timer);
              seat = { host: false };
              setRoomUI(true);
              resolve();
            }
            receive(message.state);
          }
        }
      };
      try {
        link.pipe = makePipe(handlers, fail);
      } catch (error) {
        fail(error.message);
      }
    });
  }

  async function copyRoomCode() {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(room.code);
      status("Room code copied.");
    } catch {
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents($("roomCode"));
        selection.removeAllRanges();
        selection.addRange(range);
      }
      status("Copy the room code shown above.");
    }
  }

  function chooseEntry(joining) {
    entering = joining ? "join" : "host";
    if (!seat) cancelEntry();
    status();
    $("onlineEntry").classList.remove("hide");
    $("roomCodeField").classList.toggle("hide", !joining);
    $("joinCode").required = joining;
    $("enterOnline").textContent = joining ? "Join room" : "Create room";
    $("onlineEntryStatus").textContent = "";
    $("onlineName").focus();
  }

  async function enter(event) {
    event.preventDefault();
    const button = $("enterOnline");
    if (button.disabled) return;
    button.disabled = true;
    const epoch = roomEpoch;
    $("onlineEntryStatus").textContent = entering === "join" ? "Connecting to the room…" : "Creating room…";
    try {
      const name = Room.playerName($("onlineName").value);
      if (entering === "join") {
        await joinPeer(name, $("joinCode").value.trim(), epoch);
      } else {
        await hostRoom(name, epoch);
      }
    } catch (error) {
      if (epoch === roomEpoch) $("onlineEntryStatus").textContent = error.message || "Could not set up a direct connection.";
      return;
    } finally {
      if (epoch === roomEpoch) button.disabled = false;
    }
    if (epoch === roomEpoch) $("onlineEntryStatus").textContent = "";
  }

  function standings() {
    const players = [...room.players].sort((a, b) => b.wins - a.wins || b.total - a.total || a.name.localeCompare(b.name));
    let rank = 0;
    $("leaderboardRows").innerHTML = players.map((player, index) => {
      const previous = players[index - 1];
      if (previous?.wins !== player.wins || previous?.total !== player.total) rank = index + 1;
      return `<tr><td>${rank}</td><th scope="row">${avatarMarkup(player)}${escapeHtml(player.name)}</th>
        <td class="numeric">${player.wins}</td><td class="numeric">${player.total}</td></tr>`;
    }).join("");
    $("leaderboardEmpty").classList.add("hide");
    $("leaderboardCard").classList.remove("hide");
  }

  async function makeClue(state) {
    const kind = state.mode;
    const roster = BASE_FORM_GUESS_MODES.has(kind)
      ? pokedex.filter(p => p.isDefault ?? p.id === p.speciesId) : pokedex;
    const session = { kind, current: kind === "shiny" ? null : await prepareRoundPokemon(rand(roster), kind) };
    if (kind === "specific") session.stat = rand(state.settings.stats);
    let p = session.current;
    const clue = {};
    const answer = {};
    let questions;
    if (kind === "shiny") {
      // The original chooser is tied to the local game session. Use its artwork loader here.
      for (let attempts = 0; attempts < 12; attempts += 1) {
        p = rand(roster);
        const shiny = await loadShinyArtwork(p);
        if (!shiny) continue;
        Object.assign(clue, { title: p.display, image: shiny.regular, colour: shiny.regularColour, marker: shiny.marker });
        Object.assign(answer, { shiny: shiny.shiny, colour: shiny.shinyColour, marker: shiny.shinyMarker });
        break;
      }
      if (!answer.colour) throw new Error("Shiny artwork could not be loaded.");
    } else if (NUMERIC_MODES.has(kind)) {
      Object.assign(clue, { title: p.display, image: p.sprite, types: p.types });
      if (kind === "all") answer.stats = STAT_KEYS.map(key => p.stats[key]);
      else {
        answer.target = classicTarget(session);
        clue.label = answer.target.label;
      }
    } else if (kind === "shadow") {
      const image = p.spriteImage || await loadImage(p.sprite);
      const { canvas, ctx, size } = drawPokemonToCanvas(image, 220);
      ctx.globalCompositeOperation = "source-in";
      ctx.fillStyle = "#171d27";
      ctx.fillRect(0, 0, size, size);
      clue.image = canvas.toDataURL("image/png");
    } else if (kind === "pixel") {
      clue.image = await makePixelatedImage(p);
    } else if (kind === "number") {
      clue.number = p.speciesId;
    } else if (kind === "description") {
      clue.description = p.description.replace(entryNamePattern, "________");
    } else if (kind === "question") {
      session.question = createQuestionState(p);
      clue.pattern = session.question.pattern;
      questions = Object.fromEntries(QUESTION_DEFS.map(def => {
        const count = def.id === "ability" ? Math.min(p.abilityDetails?.length || p.abilities.length, 9) : def.max;
        const hints = Array.from({ length: count }, () => def.id === "color" ? `Main colour: ${p.color}.` : answerQuestion(def.id, session));
        return [def.id, hints];
      }));
    } else {
      Object.assign(clue, { stats: p.stats, total: p.total, height: p.height, weight: p.weight, region: p.region,
        types: p.types.slice(0, 1), secondType: p.types.length > 1 });
    }
    Object.assign(answer, { id: p.id, speciesId: p.speciesId, sprite: p.sprite });
    return { clue, answer, questions };
  }

  async function prepareClue() {
    if (preparing === room.sequence) return;
    const state = room;
    const epoch = roomEpoch;
    preparing = state.sequence;
    try {
      const data = await makeClue(state);
      // The response that moved the room into preparation may still be completing.
      while (sending && epoch === roomEpoch) await new Promise(resolve => setTimeout(resolve, 25));
      if (epoch !== roomEpoch || room.sequence !== state.sequence || room.phase !== "preparing") return;
      if (await action("clue", { sequence: state.sequence, ...data })) return;
      throw new Error("Could not share the clue.");
    } catch (error) {
      if (epoch !== roomEpoch || room.sequence !== state.sequence || room.phase !== "preparing") return;
      status(`${error.message} Retrying…`);
      setTimeout(() => {
        if (epoch !== roomEpoch || room.sequence !== state.sequence || room.phase !== "preparing") return;
        preparing = undefined;
        prepareClue();
      }, 2000);
    }
  }

  function safeImage(value) {
    return typeof value === "string" && (
      /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value) ||
      /^https:\/\/raw\.githubusercontent\.com\/PokeAPI\/sprites\/[\w./-]+\.png$/i.test(value)
    ) ? value : PLACEHOLDER_SPRITE;
  }

  function safeColour(value) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : "#808080";
  }

  function showPrompt() {
    const { clue, mode } = room;
    if (mode === "question") {
      const history = room.questions.history;
      const pattern = [...history].reverse().find(hint => hint.startsWith("Name letters: "));
      $("prompt").innerHTML = `<div><h2>Question mode</h2>
        <div class="big-number">${escapeHtml(pattern ? pattern.slice(14, -1) : String(clue.pattern))}</div>
        <p>${history.length} clues used</p><ul>${history.map(hint => `<li>${escapeHtml(hint)}</li>`).join("")}</ul></div>`;
      return;
    }
    if (mode === "number") {
      $("prompt").innerHTML = `<div class="big-number">#${String(Number(clue.number)).padStart(4, "0")}</div>`;
    } else if (mode === "description") {
      const text = document.createElement("div");
      text.className = "description";
      text.textContent = String(clue.description);
      $("prompt").replaceChildren(text);
    } else if (mode === "stats") {
      const stats = Object.fromEntries(STAT_KEYS.map(stat => [stat, Number(clue.stats?.[stat])]));
      const types = Object.hasOwn(TYPE_COLORS, clue.types?.[0]) ? [clue.types[0]] : [];
      $("prompt").innerHTML = `<div>${statBars({ stats })}<p>Total ${Number(clue.total)} · ${Number(clue.height)} m ·
        ${Number(clue.weight)} kg · ${escapeHtml(String(clue.region || "Unknown"))}</p>${typePills(types)}${clue.secondType ? " · ??? type" : ""}</div>`;
    } else {
      const name = String(clue.title || "");
      const title = escapeHtml(name);
      const stage = mode === "shadow" ? " shadow" : mode === "pixel" ? " pixel" : "";
      const types = Array.isArray(clue.types) ? clue.types.filter(type => Object.hasOwn(TYPE_COLORS, type)) : [];
      $("prompt").innerHTML = `<div class="${mode === "shiny" ? "shiny-clue" : ""}"><div class="sprite-stage${stage}">
        ${markedSprite(safeImage(clue.image), name || "Pokémon clue", mode === "shiny" ? clue.marker : null)}</div>
        ${title ? `<h2>${title}</h2>` : ""}
        ${mode === "shiny" ? `<p>Marked pixel in the regular form ${colourSwatch(safeColour(clue.colour))}</p>`
          : types.length ? `<div class="pillbar">${typePills(types)}</div>` : ""}</div>`;
    }
  }

  function showQuestionControls() {
    if (room?.phase !== "guessing" || room.mode !== "question" || game?.awaitingNext) return;
    const { used, limits, history } = room.questions;
    const forced = history.length >= 9 || QUESTION_DEFS.every(q => (used[q.id] || 0) >= limits[q.id]);
    const actionSelect = $("questionAction");
    if (forced) actionSelect.value = "guess";
    actionSelect.disabled = forced;
    const isGuess = actionSelect.value === "guess";
    $("questionAnswer").classList.remove("hide");
    $("questionChoiceWrap").classList.toggle("hide", isGuess);
    $("nameAnswer").classList.toggle("hide", !isGuess);
    $("submitAnswer").textContent = isGuess ? "Submit guess" : "Ask question";
    const previous = $("questionChoice").value;
    $("questionChoice").innerHTML = QUESTION_DEFS.map(q => {
      const count = used[q.id] || 0;
      return `<option value="${q.id}" ${count >= limits[q.id] ? "disabled" : ""}>${q.label} (${count}/${limits[q.id]})</option>`;
    }).join("");
    const option = [...$("questionChoice").options].find(item => item.value === previous && !item.disabled)
      || [...$("questionChoice").options].find(item => !item.disabled);
    if (option) $("questionChoice").value = option.value;
  }

  function showRound(changed) {
    const reset = shownRound !== room.sequence || currentScreen() !== "gameScreen";
    if (reset) {
      shownRound = room.sequence;
      selectedPokemon = null;
      $("pokemonSearch").value = "";
      $("pokemonSearch").placeholder = room.mode === "number" ? "Search by Pokémon name" : "Search by Pokémon name or Pokédex number";
      $("suggestions").classList.remove("active");
      $("questionAction").value = "question";
      screen("gameScreen");
    }
    const active = room.players.findIndex(player => player.id === room.me);
    const player = room.players[active];
    const locked = room.answered.includes(room.me);
    const canAnswer = room.phase === "guessing" && !locked && player.lives !== 0;
    game = {
      kind: room.mode, flow: NUMERIC_MODES.has(room.mode) ? "classic" : "guess",
      roster: BASE_FORM_GUESS_MODES.has(room.mode) ? pokedex.filter(p => p.isDefault ?? p.id === p.speciesId) : pokedex,
      players: room.players.map(p => ({ ...p, lives: p.lives === null ? Infinity : p.lives })),
      active, awaitingNext: !canAnswer,
      onlineTarget: { label: escapeHtml(String(room.clue.label || "")) },
      roundResults: room.answered.map(id => ({ playerIndex: room.players.findIndex(p => p.id === id) }))
    };
    $("roundTitle").textContent = `Round ${room.number}${room.settings.rounds ? ` of ${room.settings.rounds}` : ""}`;
    $("roundMeta").textContent = room.mode === "shiny" ? "What colour is the marked pixel in the shiny form?"
      : game.flow === "classic" ? "Guess the value for this Pokémon." : "Identify the Pokémon from the clue.";
    renderHud();
    if (reset || changed || room.mode === "question") showPrompt();
    if (reset) {
      for (const id of answerFields) $(id).classList.add("hide");
      if (canAnswer && room.mode !== "question") renderAnswerControls();
    }
    if (!canAnswer) {
      for (const id of answerFields) $(id).classList.add("hide");
      $("suggestions").classList.remove("active");
    } else if (room.mode === "question") {
      showQuestionControls();
    }
    if (canAnswer) $("submitAnswer").classList.remove("hide");
    $("submitAnswer").disabled = !canAnswer;
    $("nextRound").classList.toggle("hide", room.phase !== "reveal" || !isHost());
    if (room.phase === "reveal") {
      $("nextRound").textContent = room.last ? "View results" : "Next question";
      $("turnStatus").textContent = isHost() ? "Round complete" : "Round complete. Waiting for the host.";
      reveal();
    } else {
      $("feedback").classList.add("hide");
      $("turnStatus").textContent = canAnswer ? "Submit your own guess"
        : player.lives === 0 ? "Eliminated. Watching the round." : `Guess locked. Waiting for ${room.waiting} more.`;
    }
  }

  function reveal() {
    const answer = pokedex.find(p => p.id === room.answer.id);
    const name = answer?.display || `Pokédex #${room.answer.speciesId}`;
    const label = escapeHtml(name);
    const image = safeImage(room.answer.shiny || room.answer.sprite || answer?.sprite);
    const actual = room.answer.colour ? `<p>Marked shiny pixel ${colourSwatch(safeColour(room.answer.colour))}</p>`
      : room.answer.target ? `<p>Actual value: ${room.answer.target.value}</p>`
      : room.answer.stats ? `<p>${STAT_KEYS.map((stat, index) => `${STAT_LABELS[stat]} ${room.answer.stats[index]}`).join(" · ")}</p>` : "";
    $("feedback").innerHTML = `<div class="round-result">
      <div class="answer-reveal">${markedSprite(image, name, room.answer.marker)}<div><h3>${label}</h3>${actual}</div></div>
      <ul class="answer-list result-list">${room.results.map(result => {
        const player = room.players.find(p => p.id === result.id);
        const guess = result.guess;
        const guessLabel = typeof guess === "string" ? guess : typeof guess === "number" ? round(guess)
          : Array.isArray(guess) ? guess.map(round).join(" · ") : pokedex.find(p => p.id === guess.id)?.display || `#${guess.speciesId}`;
        return `<li class="answer-row"><div class="result-line"><strong>${avatarMarkup(player)}${escapeHtml(player.name)}</strong>
          <span class="result-points">+${result.points} pts</span>${result.lostLife ? '<span class="result-life">-1 life</span>' : ""}</div>
          ${room.mode === "shiny" ? `<p>Picked colour ${colourSwatch(safeColour(guess))}</p>`
            : `<p>Guess: ${escapeHtml(String(guessLabel))}</p>`}</li>`;
      }).join("")}</ul></div>`;
    $("feedback").classList.remove("hide");
  }

  function showFinal() {
    game = undefined;
    const players = room.players.filter(player => !player.departed).sort((a, b) => b.score - a.score);
    const best = players[0]?.score;
    $("finalScores").innerHTML = players.map(player =>
      `<div class="answer-row"><div class="result-line"><strong>${avatarMarkup(player)}${escapeHtml(player.name)}${player.score === best ? " · Winner" : ""}</strong>
        <span class="result-points">${player.score} pts</span></div></div>`).join("");
    for (const id of ["playAgain", "anotherMode"]) $(id).classList.toggle("hide", !isHost());
    screen("gameOverScreen");
    if (!isHost()) status("Waiting for the host to start another game.");
  }

  async function submit() {
    if (room?.phase !== "guessing" || game?.awaitingNext || sending) return;
    if (room.mode === "question" && $("questionAction").value === "question") {
      await action("ask", { sequence: room.sequence, question: $("questionChoice").value });
      return;
    }
    let guess;
    if (room.mode === "shiny") guess = $("shinyGuess").value;
    else if (room.mode === "all") {
      const values = [...document.querySelectorAll(".allStat")].map(input => input.valueAsNumber);
      if (values.some(value => !Number.isFinite(value))) return badInput("Enter all six stats.");
      guess = values;
    } else if (game.flow === "classic") {
      guess = $("numericGuess").valueAsNumber;
      if (!Number.isFinite(guess)) return badInput("Enter a numeric guess.");
    } else {
      const pokemon = resolvePokemonGuess();
      if (!pokemon) return badInput("Choose a Pokémon from the search list.");
      guess = { id: pokemon.id, speciesId: pokemon.speciesId };
    }
    $("submitAnswer").disabled = true;
    if (!await action("guess", { sequence: room.sequence, guess }) && game && !game.awaitingNext) {
      $("submitAnswer").disabled = false;
    }
  }

  async function leave() {
    const message = isHost() ? "Close the room for everyone?" : "Leave this room?";
    if (!window.confirm(message)) return;
    if (await action("leave")) disconnect("You left the room.");
  }

  function leaveGame() {
    if (!isHost() || !["preparing", "guessing", "reveal"].includes(room.phase)) return;
    if (window.confirm("End this game and show the results? The room will stay open.")) {
      return action("end", { sequence: room.sequence });
    }
  }

  $("hostOnline").addEventListener("click", () => chooseEntry(false));
  $("joinOnline").addEventListener("click", () => chooseEntry(true));
  $("onlineEntry").addEventListener("submit", enter);
  $("onlineBack").addEventListener("click", () => { cancelEntry(); status(); });
  $("copyRoomCode").addEventListener("click", copyRoomCode);
  $("onlineRename").addEventListener("submit", event => event.preventDefault());
  $("startOnline").addEventListener("click", startWithProfiles);
  $("leaveOnline").addEventListener("click", leave);
  $("leaveOnlineResult").addEventListener("click", leave);
  $("setupBack").addEventListener("click", event => {
    if (!seat) return;
    event.stopPropagation();
    leave();
  });
  $("leaderboardButton").addEventListener("click", event => {
    if (!seat) return;
    event.stopPropagation();
    screen("leaderboardScreen");
    standings();
  });
  $("leaderboardBack").addEventListener("click", event => {
    if (!seat) return;
    event.stopPropagation();
    if (isHost()) {
      screen("modesScreen");
      $("leaderboardButton").classList.remove("hide");
    }
  });

  window.OnlineGame = {
    active: () => Boolean(seat), isHost, leaveGame, submit, showQuestionControls, avatarMarkup,
    setup: () => action("setup", { lives: $("startingLives").valueAsNumber, rounds: $("roundLimit").valueAsNumber }),
    mode: (mode, stats) => action("mode", { mode, stats }),
    backToSetup: () => window.confirm("Go back to game setup?") && action("setup"),
    next: () => isHost() && action("next", { sequence: room.sequence }),
    leaveResults: destination => isHost() && (destination === "replay" ? action("again")
      : action("setup", { lives: room.settings.lives, rounds: room.settings.rounds }))
  };

})();
