(() => {
  "use strict";

  const Room = window.PokedexRooms;
  const Peer = window.PokedexPeer;
  const drawing = $("avatarCanvas");
  const ink = drawing.getContext("2d");
  const avatarStrokes = [];
  let avatarBase;
  let pen;
  let pendingProfiles;
  let avatarUpdateTimer;
  let nameUpdateTimer;
  let checkpointTimer;
  const links = new Set();
  let authority;
  let guest;
  let signaller;
  let hostRelay;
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
  let deadlineTimer;
  let seatExpiryTimer;
  let localDeadline;
  let clockDisplay;
  const roomSessionKey = "pokedex-guesser-online-seat-v1";
  const roomProtocol = "pokedex-room-v18";
  const roomVersionError = "Different game versions. Everyone should reload Pokedex Guesser before joining.";
  const listNames = new Intl.ListFormat("en", { type: "conjunction" });
  const recap = new Map();
  let lastEmote = -Infinity;
  const answerFields = ["classicAnswer", "shinyAnswer", "questionAnswer", "nameAnswer", "multipleChoiceAnswer", "submitAnswer", "skipRound", "endLineRound"];
  let shownLineStage;
  let hudDisplayTimer;
  let counterFrame;
  let counterCanvases = [];
  let counterFlashUntil;
  let counterFlights = [];
  const counterPulseTime = 560;
  const counterArrowFadeTime = 280;
  let lastLightningDraw = -Infinity;
  const isHost = () => Boolean(room && room.host === room.me);
  const canDoodle = () => room?.players.filter(player => !player.departed).length >= 2;
  const currentScreen = () => document.querySelector(".screen.active")?.id;

  function waitingText(players, ids) {
    const names = (ids ?? []).map(id => players.find(player => player.id === id)?.name).filter(Boolean);
    return names.length ? `Waiting for ${listNames.format(names)}` : "";
  }

  function saveRoomSession(value) {
    try {
      if (!value) sessionStorage.removeItem(roomSessionKey);
      else sessionStorage.setItem(roomSessionKey, JSON.stringify(value, (_, item) => {
        if (item instanceof Map) return { roomMap: [...item] };
        if (item instanceof Set) return { roomSet: [...item] };
        return item;
      }));
    } catch { /* The current room remains playable when storage is unavailable. */ }
  }

  function readRoomSession() {
    try {
      return JSON.parse(sessionStorage.getItem(roomSessionKey), (_, item) => {
        if (Array.isArray(item?.roomMap)) return new Map(item.roomMap);
        if (Array.isArray(item?.roomSet)) return new Set(item.roomSet);
        return item;
      });
    } catch { return null; }
  }

  function checkpointHost() {
    clearTimeout(checkpointTimer);
    checkpointTimer = undefined;
    if (authority && authority.room.phase !== "closed") saveRoomSession({ host: true, room: authority.room, savedAt: Date.now() });
  }

  function clearDrawing() {
    ink.clearRect(0, 0, drawing.width, drawing.height);
    pen = undefined;
    avatarStrokes.length = 0;
    avatarBase = undefined;
    $("avatarUndo").disabled = true;
  }

  function repaintDrawing() {
    ink.clearRect(0, 0, drawing.width, drawing.height);
    if (avatarBase?.naturalWidth) ink.drawImage(avatarBase, 0, 0, drawing.width, drawing.height);
    for (const stroke of avatarStrokes) {
      stroke.points.forEach((at, i) => drawStroke(stroke.points[i - 1] || at, at, stroke));
    }
  }

  function restoreDrawing(avatar) {
    clearDrawing();
    if (!Room.isAvatar(avatar)) return;
    const image = new Image();
    avatarBase = image;
    image.onload = () => { if (avatarBase === image) repaintDrawing(); };
    image.src = avatar;
  }

  function point(event) {
    const box = drawing.getBoundingClientRect();
    return {
      x: (event.clientX - box.left) * drawing.width / box.width,
      y: (event.clientY - box.top) * drawing.height / box.height
    };
  }

  function drawStroke(from, to, { size, colour }) {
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
    if (pen || event.button !== 0 || avatarBase && !avatarBase.complete) return;
    const at = point(event);
    drawing.setPointerCapture(event.pointerId);
    const stroke = { size: Number($("avatarSize").value), colour: $("avatarColour").value, points: [at] };
    avatarStrokes.push(stroke);
    pen = { id: event.pointerId, at, stroke };
    $("avatarUndo").disabled = true;
    drawStroke(at, at, stroke);
    queueAvatarUpdate();
  });
  drawing.addEventListener("pointermove", event => {
    if (pen?.id !== event.pointerId) return;
    const at = point(event);
    pen.stroke.points.push(at);
    drawStroke(pen.at, at, pen.stroke);
    pen.at = at;
    queueAvatarUpdate();
  });
  for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
    drawing.addEventListener(name, event => {
      if (pen?.id !== event.pointerId) return;
      pen = undefined;
      $("avatarUndo").disabled = false;
    });
  }
  $("avatarUndo").addEventListener("click", () => {
    if (pen || !avatarStrokes.length) return;
    avatarStrokes.pop();
    repaintDrawing();
    $("avatarUndo").disabled = !avatarStrokes.length;
    queueAvatarUpdate();
  });
  $("avatarClear").addEventListener("click", () => {
    clearDrawing();
    queueAvatarUpdate();
  });

  function profileAvatar() {
    if (!avatarStrokes.length) return avatarBase?.src ?? null;
    const thumbnail = document.createElement("canvas");
    thumbnail.width = thumbnail.height = 64;
    thumbnail.getContext("2d").drawImage(drawing, 0, 0, 64, 64);
    return thumbnail.toDataURL("image/png");
  }

  function profile() {
    const name = $("lobbyName").value.trim() || room.players.find(player => player.id === room.me)?.name;
    return { name, avatar: profileAvatar() };
  }

  function clearProfileUpdates() {
    clearTimeout(nameUpdateTimer);
    clearTimeout(avatarUpdateTimer);
    nameUpdateTimer = avatarUpdateTimer = undefined;
    $("lobbyProfileStatus").textContent = "";
  }

  function queueAvatarUpdate() {
    if (room?.phase !== "lobby") return;
    avatarUpdateTimer ??= setTimeout(() => {
      avatarUpdateTimer = undefined;
      sendProfileUpdate({ avatar: profileAvatar() });
    }, 125);
  }

  function queueNameUpdate(event) {
    $("lobbyProfileStatus").textContent = "";
    if (event.isComposing) {
      clearTimeout(nameUpdateTimer);
      nameUpdateTimer = undefined;
      return;
    }
    if (room?.phase !== "lobby") return;
    nameUpdateTimer ??= setTimeout(() => {
      nameUpdateTimer = undefined;
      const name = $("lobbyName").value.trim();
      if (name) sendProfileUpdate({ name });
    }, 125);
  }

  function showProfileUpdateError(name, text) {
    if (name === undefined || name === $("lobbyName").value.trim()) $("lobbyProfileStatus").textContent = text;
  }

  function sendProfileUpdate(changes) {
    if (room?.phase !== "lobby") return;
    try {
      if (authority) saveProfileUpdate(authority.player, changes);
      else guest.pipe.send({ type: "profile-update", changes });
    } catch (error) {
      showProfileUpdateError(changes.name, error.message);
    }
  }

  function avatarMarkup(player) {
    return Room.isAvatar(player?.avatar) ? `<img class="player-avatar" src="${player.avatar}" alt="">` : "";
  }

  function status(message = "") {
    $("onlineStatus").textContent = message;
    $("onlineStatus").classList.toggle("hide", !message);
  }

  function setRoomUI(active) {
    $("gameScreen").classList.toggle("online-game", active);
    $("homeBtn").textContent = active ? "Leave game" : "Main menu";
    $("leaveOnlineResult").classList.toggle("hide", !active);
    $("leaderboardBack").classList.remove("hide");
    $("turnTimeField").classList.toggle("hide", !active);
    $("turnSeconds").disabled = !active;
    $("roomEmotes").classList.toggle("hide", !active);
    if (!active) {
      $("modeBack").classList.remove("hide");
      $("modesTitle").textContent = "Choose a mode";
      renderModeVotes();
      recap.clear();
      $("roomEmotes").open = false;
      $("emoteStream").replaceChildren();
      $("onlinePhase").classList.add("hide");
      $("onlineRecap").classList.add("hide");
      $("gameOverTitle").textContent = "Game over";
      $("turnSeconds").value = 60;
      $("doodleMode").classList.add("hide");
    }
  }

  function renderModeVotes(state) {
    const guestVoting = state && state.me !== state.host;
    for (const card of $("modesScreen").querySelectorAll(".category-choice")) {
      const mode = card.dataset.category ?? card.dataset.mode;
      const voters = state?.players.filter(player => !player.departed && player.modeVote === mode) ?? [];
      if (guestVoting) card.setAttribute("aria-pressed", voters.some(player => player.id === state.me));
      else card.removeAttribute("aria-pressed");
      const existing = card.querySelector(".mode-voters");
      const existingCount = card.querySelector(".mode-vote-count");
      if (!voters.length) {
        existing?.remove();
        existingCount?.remove();
        continue;
      }
      const avatars = existing ?? document.createElement("span");
      avatars.className = "mode-voters";
      avatars.innerHTML = voters.map(player => {
        const label = escapeHtml(`Vote from ${player.name}`);
        const picture = avatarMarkup(player) || escapeHtml([...player.name][0]);
        return `<span class="mode-voter" role="img" aria-label="${label}" title="${label}">${picture}</span>`;
      }).join("");
      if (!existing) card.append(avatars);
      const count = existingCount ?? document.createElement("span");
      count.className = "mode-vote-count";
      count.textContent = voters.length;
      count.setAttribute("role", "img");
      count.setAttribute("aria-label", `${voters.length} ${voters.length === 1 ? "vote" : "votes"}`);
      if (!existingCount) card.append(count);
    }
  }

  function updateClock(remaining) {
    clearInterval(clockDisplay);
    const element = $("roundTimer");
    element.classList.toggle("hide", remaining === undefined);
    localDeadline = remaining === undefined ? undefined : performance.now() + remaining * 1000;
    if (localDeadline === undefined) return;
    const draw = () => {
      const seconds = Math.max(0, Math.ceil((localDeadline - performance.now()) / 1000));
      element.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    };
    draw();
    clockDisplay = setInterval(draw, 200);
  }

  function lightningNoise(position, seed) {
    const cell = Math.floor(position);
    const blend = position - cell;
    const sample = index => {
      const hash = Math.imul(index + seed, 0x45d9f3b);
      return ((hash ^ hash >>> 16) & 1023) / 511.5 - 1;
    };
    const start = sample(cell);
    return start + (sample(cell + 1) - start) * blend * blend * (3 - 2 * blend);
  }

  function drawCounterLightning(canvas, time) {
    const ctx = canvas.getContext("2d");
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!ctx || width < 2 || height < 2) return;
    const scale = Math.min(window.devicePixelRatio || 1, 1.75);
    const pixelWidth = Math.round(width * scale), pixelHeight = Math.round(height * scale);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineJoin = ctx.lineCap = "round";

    const compact = canvas.id !== "counterLightning";
    const edge = compact ? 4 : Math.min(20, Math.max(8, Math.min(width, height) * .035));
    if (width <= edge * 2 || height <= edge * 2) return;
    const corners = [[edge, edge], [width - edge, edge], [width - edge, height - edge], [edge, height - edge]];
    const perimeter = 2 * (width + height - 4 * edge);
    const seconds = time / 1000;
    let travelled = 0;
    for (let side = 0; side < corners.length; side++) {
      const [x, y] = corners[side];
      const [endX, endY] = corners[(side + 1) % corners.length];
      const length = Math.hypot(endX - x, endY - y);
      if (length < 1) continue;
      const dx = (endX - x) / length, dy = (endY - y) / length;
      const seed = 271 * (side + 1);
      const point = (distance, depth) => [x + dx * distance - dy * depth, y + dy * distance + dx * depth];
      const pulse = distance => {
        const cycle = perimeter / 2;
        const position = (travelled + distance - seconds * perimeter * .43 + perimeter * .18) % cycle;
        const phase = (position + cycle) % cycle;
        return Math.exp(-Math.pow(Math.min(phase, cycle - phase) / Math.min(90, cycle * .16), 2));
      };

      const points = [];
      const segments = Math.max(8, Math.ceil(length / 7));
      ctx.beginPath();
      ctx.moveTo(x, y);
      for (let index = 0; index <= segments; index++) {
        const distance = length * index / segments;
        const taper = Math.min(1, distance / 38, (length - distance) / 38);
        const large = lightningNoise(distance / 29 - seconds * 3.1, seed);
        const fine = lightningNoise(distance / 5 + seconds * 8, seed + 173);
        const depth = taper * (large * edge * 1.03 + fine * (compact ? 2 : 4));
        points.push({ distance, depth });
        ctx.lineTo(...point(distance, depth));
      }

      const core = ctx.createLinearGradient(x, y, endX, endY);
      const glow = ctx.createLinearGradient(x, y, endX, endY);
      for (let index = 0; index <= 18; index++) {
        const fraction = index / 18;
        const intensity = pulse(length * fraction);
        core.addColorStop(fraction, `rgb(${Math.round(105 + intensity * 150)} ${Math.round(185 + intensity * 70)} 255 / ${.57 + intensity * .43})`);
        glow.addColorStop(fraction, `rgb(45 147 255 / ${.12 + intensity * .31})`);
      }
      ctx.lineWidth = compact ? 4 : 6.5;
      ctx.strokeStyle = glow;
      ctx.stroke();
      ctx.lineWidth = 1.4;
      ctx.strokeStyle = core;
      ctx.stroke();

      // Branches drift from the main arc and brighten as each pulse reaches their root.
      for (let fork = 1; fork <= 3; fork++) {
        const drift = Math.sin(seconds * (1.25 + fork * .18) + side + fork) * .075;
        const root = points[Math.round(segments * (fork / 4 + drift))];
        const reach = Math.min(length / 5, 42 + fork * 12);
        const direction = fork === 2 ? -1 : 1;
        const intensity = pulse(root.distance);
        ctx.beginPath();
        ctx.moveTo(...point(root.distance, root.depth));
        for (let step = 1; step <= 9; step++) {
          const fraction = step / 9;
          const distance = root.distance + direction * reach * fraction;
          const drift = lightningNoise(fraction * 8 - seconds * 4, seed + fork * 97) * (compact ? 3 : 7);
          const depth = root.depth + fraction * (edge * (1 + fork * .33) + drift);
          ctx.lineTo(...point(distance, depth));
        }
        ctx.lineWidth = 3.1;
        ctx.strokeStyle = `rgb(39 132 255 / ${.09 + intensity * .26})`;
        ctx.stroke();
        ctx.lineWidth = .8;
        ctx.strokeStyle = `rgb(142 210 255 / ${.26 + intensity * .65})`;
        ctx.stroke();
      }
      travelled += length;
    }
  }

  function counterFlashOpacity(remainingMs) {
    if (remainingMs >= 5000) return 1;
    const elapsed = (5000 - remainingMs) / 1000;
    const growth = Math.log(5 / 1.6) / 5;
    const phase = 1.6 * Math.expm1(growth * elapsed) / growth;
    return .55 + .45 * (.5 + .5 * Math.cos(2 * Math.PI * phase));
  }

  function animateCounterEffects(time) {
    counterFrame = undefined;
    if (counterFlashUntil !== undefined) {
      const remaining = counterFlashUntil - Date.now();
      $("counterEffect").style.opacity = remaining > 0 ? counterFlashOpacity(remaining) : 0;
      if (remaining <= 0) counterFlashUntil = undefined;
    }
    if (counterCanvases.length && time - lastLightningDraw >= 1000 / 36) {
      for (const canvas of counterCanvases) drawCounterLightning(canvas, time);
      lastLightningDraw = time;
    }
    if (counterFlights.length) drawCounterArrows();
    if (counterFlashUntil !== undefined || counterCanvases.length || counterFlights.length) {
      counterFrame = requestAnimationFrame(animateCounterEffects);
    }
  }

  function setCounterEffects(state, flashUntil, canvases) {
    const effect = $("counterEffect");
    effect.dataset.state = state;
    counterCanvases = state === "paralyzed" ? [$("counterLightning"), ...canvases] : canvases;
    counterFlashUntil = reducedMotion.matches ? undefined : flashUntil;
    if (counterFlashUntil === undefined) effect.style.opacity = "";
    if (!reducedMotion.matches && (counterFlashUntil !== undefined || counterCanvases.length || counterFlights.length)) {
      counterFrame ??= requestAnimationFrame(animateCounterEffects);
    } else {
      if (counterFrame !== undefined) cancelAnimationFrame(counterFrame);
      counterFrame = undefined;
      lastLightningDraw = -Infinity;
      for (const canvas of counterCanvases) drawCounterLightning(canvas, 0);
    }
  }

  window.addEventListener("resize", updateCounterHud);
  window.addEventListener("scroll", drawCounterArrows, { capture: true, passive: true });
  reducedMotion.addEventListener("change", updateCounterHud);

  function drawCounterArrows() {
    const hud = $("hud");
    const viewport = hud.getBoundingClientRect();
    const now = Date.now() - (game?.hyperClockOffset ?? 0);
    counterFlights = counterFlights.filter(flight => now - flight.sentAt < counterPulseTime + counterArrowFadeTime);
    const arrows = [...hud.querySelectorAll("[data-attack-target]")].map(source =>
      ({ source, target: hud.children[Number(source.dataset.attackTarget)] }));
    for (const { from, to, sentAt } of counterFlights) {
      arrows.push({ source: hud.children[from], target: hud.children[to], elapsed: Math.max(0, now - sentAt) });
    }
    const paths = [];
    for (const { source, target, elapsed } of arrows) {
      if (!source || !target || !viewport.width || !viewport.height) continue;
      const from = source.getBoundingClientRect();
      const to = target.getBoundingClientRect();
      const x1 = from.left + from.width / 2;
      const x2 = to.left + to.width / 2;
      if ([x1, x2].some(x => x < Math.max(0, viewport.left) || x > Math.min(innerWidth, viewport.right)) ||
          Math.max(from.bottom, to.bottom) < 0 || Math.min(from.top, to.top) > innerHeight) continue;
      let y1, y2, controlX, controlY;
      if (Math.abs(from.top - to.top) < 8) {
        const rise = Math.min(90, Math.max(28, Math.abs(x1 - x2) * .25));
        y1 = from.top - 2;
        y2 = to.top - 2;
        controlX = (x1 + x2) / 2;
        controlY = Math.min(from.top, to.top) - rise;
      } else {
        const down = from.top < to.top;
        y1 = down ? from.bottom + 2 : from.top - 2;
        y2 = down ? to.top - 2 : to.bottom + 2;
        controlX = (x1 + x2) / 2 + (x1 <= x2 ? 35 : -35);
        controlY = (y1 + y2) / 2;
      }
      const path = `M ${x1} ${y1} Q ${controlX} ${controlY} ${x2} ${y2}`;
      const opacity = elapsed === undefined ? 1 : 1 - Math.max(0, elapsed - counterPulseTime) / counterArrowFadeTime;
      paths.push(`<path d="${path}" opacity="${opacity}" marker-end="url(#counterArrowhead)"></path>`);
      if (elapsed !== undefined && elapsed < counterPulseTime) {
        const t = elapsed / counterPulseTime;
        const point = (start, control, end) => (1 - t) ** 2 * start + 2 * (1 - t) * t * control + t ** 2 * end;
        paths.push(`<circle class="counter-arrow-pulse" cx="${point(x1, controlX, x2)}" cy="${point(y1, controlY, y2)}" r="5"></circle>`);
      }
    }
    const markup = paths.join("");
    const group = $("counterArrowPaths");
    if (group.innerHTML !== markup) group.innerHTML = markup;
    $("counterArrows").classList.toggle("hide", !paths.length);
  }

  function updateCounterHud() {
    const notice = $("counterNotice");
    const me = room?.race && room.players.find(player => player.id === room.me);
    const counter = me?.counter;
    const offset = game?.hyperClockOffset ?? 0;
    const now = Date.now() - offset;
    const seconds = until => Math.ceil((until - now) / 1000);
    const incomingAttack = now < counter?.incoming?.deadline;
    const paralysis = now < counter?.paralyzedUntil;
    const streak = $("counterStreak");
    streak.classList.toggle("hide", !counter);
    if (counter) {
      const required = counter.requiredStreak ?? 3;
      const coolingDown = now < counter.cooldownUntil;
      const [state, label, value, suffix] = incomingAttack
        ? ["blocked", "Blocked", counter.incoming.total - counter.incoming.remaining, `/${counter.incoming.total}`]
        : paralysis ? ["paralyzed", "Paralazed", seconds(counter.paralyzedUntil), "s"]
          : coolingDown ? ["cooldown", "Cooldown", seconds(counter.cooldownUntil), "s"]
            : ["streak", "Streak", counter.streak, `/${required}`];
      streak.dataset.state = state;
      streak.children[0].textContent = `${label}: `;
      streak.children[1].textContent = value;
      streak.children[2].textContent = suffix;
      streak.toggleAttribute("data-ready", state === "streak" && counter.streak >= required);
    }
    let message = "";
    if (incomingAttack) {
      message = counter.incoming.from === null ? "Lead attack. Score at least 50 points on an answer to block it." : "Incoming attack.";
    } else if (paralysis) {
      message = "Paralyzed. Answers earn half points until the countdown ends.";
    }
    if (notice.textContent !== message) notice.textContent = message;
    notice.classList.toggle("hide", !message);

    const contenders = currentScreen() === "gameScreen" ? game?.players ?? [] : [];
    const leaders = hudLeaders(contenders, now);
    const canvases = [];
    counterFlights = [];
    for (const [index, box] of [...$("hud").querySelectorAll(".statbox")].entries()) {
      const player = contenders[index];
      const status = room?.race && player?.counter;
      const leading = contenders.length >= 2 && Boolean(leaders[index]);
      delete box.dataset.attackTarget;
      if (!status) {
        delete box.dataset.counterStatus;
        if (leading) box.dataset.playerGlow = "leader";
        else delete box.dataset.playerGlow;
        continue;
      }
      const incoming = now < status.incoming?.deadline;
      const paralyzed = now < status.paralyzedUntil;
      const coolingDown = now < status.cooldownUntil;
      const required = status.requiredStreak ?? 3;
      const ready = !incoming && !paralyzed && !coolingDown && status.streak >= required;
      box.dataset.counterStatus = incoming ? "incoming" : paralyzed ? "paralyzed" : ready ? "ready" : "";
      const attackGlow = incoming ? "incoming" : ready ? "ready" : "";
      const showLeader = leading && (!attackGlow || (!reducedMotion.matches && Math.floor(now / 1000) % 2 === 1));
      if (showLeader) box.dataset.playerGlow = "leader";
      else if (attackGlow) box.dataset.playerGlow = attackGlow;
      else delete box.dataset.playerGlow;
      if (ready) {
        const target = Room.counterTarget(contenders, player, now);
        if (target) box.dataset.attackTarget = contenders.indexOf(target);
      }
      if (paralyzed) canvases.push(box.querySelector(".counter-card-lightning"));
      if (!reducedMotion.matches && now - status.lastAttackAt < counterPulseTime + counterArrowFadeTime) {
        const target = contenders.findIndex(rival => rival.id === status.lastTarget);
        if (target >= 0) counterFlights.push({ from: index, to: target, sentAt: status.lastAttackAt });
      }
    }
    const flashUntil = incomingAttack && counter.incoming.deadline - now < 5000
      ? counter.incoming.deadline + offset : undefined;
    setCounterEffects(incomingAttack ? "incoming" : paralysis ? "paralyzed" : "", flashUntil, canvases);
    drawCounterArrows();
  }

  function disconnect(message, preserveSeat = false) {
    roomEpoch += 1;
    clearTimeout(deadlineTimer);
    clearTimeout(seatExpiryTimer);
    clearInterval(hudDisplayTimer);
    hudDisplayTimer = undefined;
    if (!preserveSeat) saveRoomSession(null);
    updateClock();
    doodle.reset();
    destroyLinePlayer();
    renderLineHistory([]);
    shownLineStage = undefined;
    clearProfileRequest();
    clearProfileUpdates();
    clearTimeout(checkpointTimer);
    checkpointTimer = undefined;
    const previousPeer = signaller;
    const previousRelay = hostRelay;
    guest = authority = signaller = hostRelay = undefined;
    cancelRequest("The room closed.");
    const previousLinks = [...links];
    links.clear();
    previousLinks.forEach(link => { clearTimeout(link.timer); link.pipe.close(); });
    previousRelay?.close();
    previousPeer?.destroy();
    seat = room = game = shownPhase = shownRound = preparing = undefined;
    updateCounterHud();
    $("spectatorControls").classList.add("hide");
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
    if (state.phase === "closed") return disconnect(isHost() ? "You closed the room." : "The host closed the room.");
    const joining = !room;
    const changed = shownPhase !== state.phase;
    if (room?.phase === "lobby" && state.phase !== "lobby") clearProfileUpdates();
    const newRace = state.race && state.race.id !== room?.race?.id;
    room = state;
    shownPhase = state.phase;
    if (state.serverNow !== undefined && state.phase !== "finished") {
      hudDisplayTimer ??= setInterval(() => {
        updateSurvivalHud();
        updateCounterHud();
      }, 150);
    } else {
      clearInterval(hudDisplayTimer);
      hudDisplayTimer = undefined;
    }
    if (!state.race) updateCounterHud();
    const loadingClue = state.phase === "preparing";
    $("nextRound").disabled = loadingClue;
    $("doodlePanel").inert = loadingClue;
    const spam = state.race && state.settings?.modifiers?.includes("spam");
    const survival = state.race && state.settings?.modifiers?.includes("hyper-demon");
    $("roundTimer").setAttribute("aria-label", spam ? "Spam Mode time remaining" : "Time remaining");
    const isLineAnimation = room.mode === "line" && room.line?.animation && room.phase === "guessing";
    updateClock(survival ? undefined : spam ? state.race.matchSecondsLeft : state.doodle?.secondsLeft ?? state.secondsLeft);
    if (!spam && !survival && !isLineAnimation && room.settings?.turnSeconds === 0 && ["guessing", "line-final", "picking", "drawing", "describing", "phone-guess", "final-guess", "ranking"].includes(room.phase)) {
      $("roundTimer").textContent = "Untimed";
      $("roundTimer").classList.remove("hide");
    }
    const phase = {
      picking: ["Choose Pokémon", "draw"], countdown: ["Get ready", "draw"],
      preview: ["Preview", "draw"], drawing: room.doodle?.drawer && room.doodle.drawer !== room.me ? undefined : ["Draw", "draw"],
      describing: ["Describe", "guess"],
      "phone-guess": ["Final guess", "guess"],
      "final-guess": ["Final guess", "guess"],
      "line-final": ["Final guess", "guess"],
      ranking: ["Vote", "reveal"]
    }[room.phase];
    if (!loadingClue) {
      const inRound = phase || room.doodle?.phone || ["guessing", "line-final", "drawing", "reveal"].includes(room.phase);
      showRoundMode(inRound ? room.mode : null);
      $("onlinePhase").classList.toggle("hide", !phase);
      if (inRound) $("roundTitle").textContent = `Round ${room.number}`;
      if (phase) {
        $("onlinePhase").textContent = phase[0];
        $("onlinePhase").dataset.tone = phase[1];
      }
    }
    if (newRace || (!room.race && changed && room.phase === "preparing" && room.number === 1)) recap.clear();
    if (room.phase === "reveal" && !room.doodle?.phone && !room.race?.spectating && !recap.has(room.sequence)) rememberRound();
    const host = isHost();
    $("spectatorControls").classList.toggle("hide", !room.race?.spectating);
    if (room.race) {
      showRace(changed);
      if (host) prepareRaceClue();
      return;
    }
    if (room.phase === "lobby") {
      if (changed) {
        const profile = room.players.find(player => player.id === room.me);
        if (joining) restoreDrawing(profile?.avatar);
        $("lobbyName").value = profile?.name || "";
        screen("lobbyScreen");
      }
      $("roomCode").textContent = room.code;
      const meter = $("onlineLarpMeter");
      meter.querySelector("input").disabled = !host;
      if (changed || !host) updateLarpMeter(meter, state.larpLevel ?? window.PokedexLarp.defaultLevel);
      $("startOnline").classList.toggle("hide", !host);
      $("copyRoomCode").classList.toggle("hide", !host);
      $("copyRoomLink").classList.toggle("hide", !host);
      $("roomInvite").classList.toggle("hide", !host);
      if (host && changed) $("roomInvite").open = false;
      $("roomPlayers").replaceChildren(...room.players.filter(player => !player.departed).map(player => {
        const line = document.createElement("li");
        line.dataset.playerId = player.id;
        const role = player.id === room.host ? "Host" : "Player";
        line.innerHTML = `${avatarMarkup(player)}<strong>${escapeHtml(player.name)}</strong>
          <span class="room-player-role">${role}${player.id === room.me ? " · You" : ""}</span>`;
        if (host && player.id !== room.host) {
          const kick = document.createElement("button");
          kick.type = "button";
          kick.className = "ghost room-kick";
          kick.textContent = "Kick";
          kick.setAttribute("aria-label", `Kick ${player.name}`);
          kick.addEventListener("click", () => {
            if (!pendingProfiles) action("kick", { playerId: player.id });
          });
          line.append(kick);
        }
        return line;
      }));
    } else if (["setup", "modes", "preparing"].includes(room.phase)) {
      game = undefined;
      if (room.phase === "modes") {
        $("modesTitle").textContent = host ? "Choose a mode" : "Vote for a mode";
        $("modeBack").classList.toggle("hide", !host);
        $("leaderboardBack").classList.remove("hide");
        $("doodleMode").classList.remove("hide");
        $("doodleMode").disabled = !canDoodle();
        renderModeVotes(room);
        if (changed) {
          status();
          screen("modesScreen");
          $("leaderboardButton").classList.remove("hide");
        }
        if (currentScreen() === "leaderboardScreen") standings();
        return;
      }
      if (!host) {
        if (currentScreen() !== "leaderboardScreen") screen("leaderboardScreen");
        $("leaderboardBack").classList.add("hide");
        status(room.phase === "setup" ? "Waiting for the host to finish setup." : "Preparing the next question…");
        standings();
        return;
      }
      if (room.phase === "setup" && changed) {
        const players = room.players.filter(player => !player.departed);
        showMarathonSetup(room.matchMode, true, room.settings?.marathonWeights, players.length,
          ["marathon", "line"].includes(room.matchMode) ? room.settings?.modifiers : undefined, room.settings?.spamMinutes, room.settings?.choices, players,
          room.settings?.referencePlayers ?? room.settings?.showReference);
        if (room.settings) {
          $("startingLives").value = room.settings.lives;
          $("roundLimit").value = room.settings.rounds;
          $("turnSeconds").value = room.settings.turnSeconds;
        }
        if (room.matchMode === Room.phoneMode) $("roundLimit").value = 1;
        screen("setupScreen");
      } else if (room.phase === "setup") {
        const players = room.players.filter(player => !player.departed);
        renderSetupPlayers("choicePlayers", players);
        renderSetupPlayers("referencePlayers", players);
        if (room.matchMode === "marathon") updateMarathonOdds(players.length);
      }
      if (room.phase === "preparing") {
        if (room.serverNow !== undefined && currentScreen() === "gameScreen") {
          game = { players: room.players, active: -1, awaitingNext: true, roundResults: [], hyperClockOffset: Date.now() - room.serverNow };
          renderHud();
        }
        prepareClue();
      }
      return;
    }
    if (room.doodle) {
      if (changed) status();
      $("quizLayout").classList.add("hide");
      $("doodlePanel").classList.remove("hide");
      if (currentScreen() !== "gameScreen") screen("gameScreen");
      $("homeBtn").classList.toggle("hide", !host || room.phase === "finished");
      const active = room.doodle.drawer || room.me;
      game = {
        unscored: Boolean(room.doodle.phone),
        players: room.players.map(player => ({ ...player, lives: room.mode === "gartic" && !player.hyper ? Infinity : player.lives ?? Infinity })),
        hyperClockOffset: room.serverNow === undefined ? 0 : Date.now() - room.serverNow,
        active: room.players.findIndex(player => player.id === active), roundResults: [],
        awaitingNext: room.phase !== "drawing"
      };
      renderHud();
      doodle.render(room);
      return;
    } else if (room.phase === "guessing" || room.phase === "line-final" || room.phase === "reveal") {
      if (changed) status();
      doodle.reset();
      $("doodlePanel").classList.add("hide");
      $("quizLayout").classList.remove("hide");
      showRound(changed);
    }
    if (room.phase === "finished") showFinal();
  }

  function sendRoomState(pipe, state) {
    const { ownStrokes, drawings, ...doodle } = state.doodle ?? {};
    const lists = Object.entries(drawings ?? {});
    if (ownStrokes) lists.push([null, ownStrokes]);
    if (lists.reduce((total, [, strokes]) => total + strokes.length, 0) <= 8192) {
      pipe.send({ type: "state", state });
      return;
    }

    // Keep each packet small and freeze the drawing history while it waits to send.
    const saved = lists.map(([id, strokes]) => [id, strokes.slice()]);
    function* packets() {
      for (const [id, strokes] of saved) {
        for (let start = 0; start < strokes.length; start += 512) {
          yield { type: "drawing-part", revision: state.revision, id, strokes: strokes.slice(start, start + 512) };
        }
      }
      yield { type: "state", state: { ...state, doodle }, drawingParts: true };
    }
    pipe.sendBatch(packets());
  }

  function receiveDrawingPart(link, message) {
    const { revision, id, strokes } = message;
    if (!Number.isSafeInteger(revision) || (id !== null && typeof id !== "string") ||
        !Array.isArray(strokes) || strokes.length > 512) return;
    if (link.drawings?.revision !== revision) link.drawings = { revision, lists: new Map() };
    const lists = link.drawings.lists;
    if (!lists.has(id)) lists.set(id, []);
    lists.get(id).push(...strokes);
  }

  function publish() {
    if (!authority) return;
    const current = authority;
    checkpointHost();
    const failed = [];
    for (const link of links) {
      if (!link.member || !link.pipe) continue;
      try {
        sendRoomState(link.pipe, Room.snapshot(current.room, link.member));
      } catch {
        failed.push(link);
      }
    }
    receive(Room.snapshot(current.room, current.player));
    failed.forEach(link => link.pipe.close());
    scheduleDeadline(current);
    scheduleSeatExpiry(current);
  }

  function receiveProfileUpdate(update) {
    if (room?.phase !== "lobby" || !Number.isSafeInteger(update.revision) || update.revision <= room.revision) return;
    const player = room.players.find(member => member.id === update.playerId && !member.departed);
    if (!player) return;
    const { name, avatar } = update;
    const line = [...$("roomPlayers").children].find(item => item.dataset.playerId === player.id);
    if (typeof name === "string") {
      player.name = name;
      if (line) {
        line.querySelector("strong").textContent = name;
        line.querySelector(".room-kick")?.setAttribute("aria-label", `Kick ${name}`);
      }
    }
    if (avatar === null || Room.isAvatar(avatar)) {
      player.avatar = avatar;
      const image = line?.querySelector(".player-avatar");
      if (avatar === null) image?.remove();
      else if (image) image.src = avatar;
      else line?.insertAdjacentHTML("afterbegin", avatarMarkup(player));
    }
    room.revision = update.revision;
  }

  function saveProfileUpdate(player, { name, avatar }) {
    const current = authority.room;
    if (current.phase !== "lobby" || player.departed) return;
    const changedName = name !== undefined && name !== player.name;
    const changedAvatar = avatar !== undefined && avatar !== player.avatar;
    if (!changedName && !changedAvatar) return;
    Room.act(current, player, { action: "name", name: changedName ? name : player.name, avatar });
    const update = { type: "profile-update", revision: current.revision, playerId: player.id,
      name: changedName ? player.name : undefined, avatar: changedAvatar ? player.avatar : undefined };
    receiveProfileUpdate(update);
    checkpointTimer ??= setTimeout(checkpointHost, 250);
    for (const link of [...links]) {
      if (!link.member) continue;
      try { link.pipe.send(update); }
      catch { link.pipe.close(); }
    }
  }

  function scheduleSeatExpiry(current) {
    clearTimeout(seatExpiryTimer);
    if (current.room.phase === "closed") return;
    const until = Math.min(...current.room.players.filter(member => !member.departed).map(member => member.rejoinUntil ?? Infinity));
    if (!Number.isFinite(until)) return;
    seatExpiryTimer = setTimeout(() => {
      if (authority !== current) return;
      Room.expireReservedSeats(current.room);
      publish();
    }, Math.max(1, until - Date.now()));
  }

  function scheduleDeadline(current) {
    clearTimeout(deadlineTimer);
    const deadline = Room.nextDeadline(current.room);
    if (!Number.isFinite(deadline) || ["closed", "finished"].includes(current.room.phase)) return;
    deadlineTimer = setTimeout(() => {
      if (authority !== current) return;
      if (Room.tick(current.room)) publish();
      else scheduleDeadline(current);
    }, Math.max(1, deadline - Date.now()));
  }

  function cancelRequest(reason, result) {
    if (!pendingRequest) return;
    const request = pendingRequest;
    pendingRequest = undefined;
    clearTimeout(request.timer);
    if (reason) request.reject(new Error(reason));
    else request.resolve(result);
  }

  async function action(name, details = {}) {
    if (!seat || sending) return false;
    const epoch = roomEpoch;
    sending = true;
    try {
      const payload = { action: name, ...details };
      status();
      let result;
      if (authority) {
        result = Room.act(authority.room, authority.player, payload);
        if (name === "kick") {
          for (const link of links) {
            if (link.member?.id !== result) continue;
            links.delete(link);
            try {
              link.pipe.send({ type: "kicked" });
              setTimeout(() => link.pipe.close(), 400);
            } catch {
              link.pipe.close();
            }
          }
        }
        if (room.revision !== authority.room.revision) publish();
        else checkpointHost();
      } else {
        const id = ++requestId;
        result = await new Promise((resolve, reject) => {
          pendingRequest = { id, resolve, reject, timer: setTimeout(() => cancelRequest("The host did not respond. Try again."), 12_000) };
          try {
            guest.pipe.send({ type: "action", id, payload });
          } catch (error) {
            cancelRequest(error.message);
          }
        });
      }
      if (epoch === roomEpoch && name === "name") status("Profile saved.");
      return result ?? true;
    } catch (error) {
      if (authority && room?.revision !== authority.room.revision) publish();
      if (epoch === roomEpoch) status(error.message || "The update could not be sent.");
      return false;
    } finally {
      if (epoch === roomEpoch) sending = false;
    }
  }

  function relayInk(painter, payload) {
    const current = authority.room;
    if (current.mode !== "gartic" || current.phase !== "drawing") return;
    const message = { type: "ink", sequence: payload.sequence, strokes: payload.strokes, undoTo: payload.undoTo };
    for (const link of [...links]) {
      if (!link.member || link.member.id === painter.id) continue;
      // Drawings can be recovered from the full snapshot on the next phase change.
      try { link.pipe.send(message); } catch { continue; }
    }
    if (painter.id !== authority.player.id) doodle.drawLive(message);
  }

  function sendInk(sequence, update) {
    if (!seat || room.sequence !== sequence || room.phase !== "drawing") return;
    const payload = { action: "ink", sequence, step: room.doodle?.phone?.step, ...update };
    if (authority) {
      const phase = authority.room.phase;
      try {
        Room.act(authority.room, authority.player, payload);
        checkpointTimer ??= setTimeout(checkpointHost, 250);
        relayInk(authority.player, payload);
      } catch (error) {
        if (phase !== authority.room.phase) publish();
        else status(error.message);
      }
    } else {
      try { guest.pipe.send({ type: "ink", payload }); } catch (error) { status(error.message); }
    }
  }

  const doodle = window.PokedexDoodle.create({ action, sendInk, isHost, waitingText });

  function dropLink(link) {
    clearTimeout(link.timer);
    if (!links.delete(link)) return;
    if (authority && link.member && authority.room.phase !== "closed") {
      if (!link.member.departed && authority.room.players.includes(link.member)) Room.reserveSeat(authority.room, link.member);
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
    clearProfileRequest();
    action("lock", { ...profile(), larpLevel: readLarpLevel($("onlineLarpMeterLevel")) });
  }

  function startWithProfiles() {
    if (!isHost() || room.phase !== "lobby" || pendingProfiles || sending || !$("onlineRename").reportValidity()) return;
    const request = { id: ++requestId, peers: new Set([...links].filter(link => link.member)) };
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
        if (message.token) {
          link.member = Room.resumeSeat(authority.room, message.token);
          if (!link.member) Room.problem(403, "Your saved seat has expired.");
          for (const previous of links) {
            if (previous === link || previous.member !== link.member) continue;
            links.delete(previous);
            try { previous.pipe.send({ type: "seat-replaced" }); } catch { /* Connection already closed. */ }
            setTimeout(() => previous.pipe.close(), 400);
          }
        } else {
          if (pendingProfiles) Room.problem(409, "The game is starting. Try again if the room stays open.");
          link.member = Room.join(authority.room, message.name);
        }
        clearTimeout(link.timer);
        link.pipe.send({ type: "seat", token: link.member.token });
        publish();
        status(`${link.member.name} joined.`);
      } else if (message.type === "profile" && pendingProfiles?.id === message.id && pendingProfiles.peers.has(link)) {
        const request = pendingProfiles;
        try {
          saveProfileUpdate(link.member, { ...message.profile, name: Room.playerName(message.profile?.name) });
        } catch (error) {
          clearProfileRequest();
          const text = error.status ? error.message : "The profile could not be saved.";
          status(`${link.member.name} could not save their profile. ${text}`);
          link.pipe.send({ type: "profile-error", text });
          return;
        }
        if (pendingProfiles !== request) return;
        request.peers.delete(link);
        finishProfileRequest();
      } else if (message.type === "profile-update" && link.member) {
        try { saveProfileUpdate(link.member, message.changes ?? {}); }
        catch (error) {
          link.pipe.send({ type: "profile-update-error", name: message.changes?.name,
            text: error.status ? error.message : "The profile could not be updated." });
        }
      } else if (message.type === "ink" && link.member) {
        if (message.payload?.action !== "ink") return;
        Room.act(authority.room, link.member, message.payload);
        checkpointTimer ??= setTimeout(checkpointHost, 250);
        relayInk(link.member, message.payload);
      } else if (message.type === "emote" && link.member) {
        relayEmote(link.member, message.emote);
      } else if (message.type === "action" && link.member && Number.isSafeInteger(message.id)) {
        if (!message.payload || typeof message.payload !== "object") Room.problem(400, "Invalid room action.");
        const revision = authority.room.revision;
        const result = Room.act(authority.room, link.member, message.payload);
        link.pipe.send({ type: "ack", id: message.id, result });
        if (message.payload.action === "leave") {
          links.delete(link);
          setTimeout(() => link.pipe.close(), 400);
        }
        if (authority.room.revision !== revision) publish();
        else checkpointHost();
      }
    } catch (error) {
      if (shownPhase !== authority?.room.phase) publish();
      try {
        link.pipe.send({ type: "error", id: message.id, text: error.status ? error.message : "The host could not process that update." });
      } catch {
        link.pipe.close();
      }
    }
  }

  function acceptConnection(connection) {
    if (!authority || !/^pokedex-room-v\d+$/.test(connection.label)) {
      connection.close();
      return;
    }
    acceptLink(handlers => Peer.transport(connection, handlers), connection.label !== roomProtocol ? roomVersionError : "", { quietNegotiationFail: Boolean(hostRelay) });
  }

  function acceptRelayConnection(makePipe, protocol) {
    if (!authority || !/^pokedex-room-v\d+$/.test(protocol || "")) return;
    acceptLink(makePipe, protocol !== roomProtocol ? roomVersionError : "");
  }

  function acceptLink(makePipe, rejected, options = {}) {
    const reason = rejected || (links.size >= Room.maxPlayers + 3 ? "This room has too many connection attempts. Try again." : "");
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
      close(reason) {
        dropLink(link);
        if (reason && !link.member && authority && !options.quietNegotiationFail) {
          status(`A player could not connect. ${reason}`);
        }
      },
      message: message => receiveGuest(link, message)
    });
    links.add(link);
    link.timer = setTimeout(() => link.pipe.close(), 35_000);
  }

  function attachHost(peer, created) {
    signaller = peer;
    authority = created;
    seat = { host: true };
    hostRelay?.close();
    hostRelay = Peer.hostRelay?.(created.room.code, acceptRelayConnection);
    let reconnectTimer;
    let reconnectDelay = 1000;
    peer.on("open", () => {
      clearTimeout(reconnectTimer);
      if (signaller === peer && reconnectDelay > 1000) status("Room service reconnected. New players can join.");
      reconnectDelay = 1000;
    });
    peer.on("connection", acceptConnection);
    peer.on("disconnected", () => {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        if (signaller === peer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15_000);
    });
    peer.on("error", () => {
      if (signaller === peer) status("New players may be unable to join while the signalling service reconnects.");
    });
    peer.on("close", () => {
      clearTimeout(reconnectTimer);
      if (signaller === peer) recoverRoom("The room connection closed.");
    });
    setRoomUI(true);
    publish();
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
      attachHost(peer, created);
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

  async function joinPeer(name, code, epoch, token) {
    if (!/^[0-9]{6}$/.test(code)) throw new Error("Enter the six-digit room code.");
    const forceRelay = new URLSearchParams(location.search).get("relay") === "1";
    let peerUnavailable = false;
    if (!forceRelay) {
      try {
        $("onlineEntryStatus").textContent = "Contacting the room service…";
        const peer = await Peer.open();
        if (epoch !== roomEpoch) {
          peer.destroy();
          return;
        }
        signaller = peer;
        $("onlineEntryStatus").textContent = "Connecting to the host’s browser…";
        await joinTransport(name, code, token, (handlers, fail) => {
          peer.on("error", error => {
            if (error.type === "peer-unavailable") {
              peerUnavailable = true;
              fail("Room not found. Check the code and whether the host still has the game open.");
            } else if (error.type === "webrtc") {
              fail("WebRTC could not start in this browser. Try joining again.");
            } else {
              fail("Lost contact with the multiplayer room service. Try joining again.");
            }
          });
          const connection = peer.connect(Peer.roomId(code), { label: roomProtocol, reliable: true });
          if (!connection) throw new Error("Could not start the connection. Try again.");
          return Peer.transport(connection, handlers);
        }, () => {
          if (signaller === peer) signaller = undefined;
          peer.destroy();
        }, 9_000);
        return;
      } catch (error) {
        if (epoch !== roomEpoch || seat || error.fromHost || !Peer.connectRelay) throw error;
      }
    }
    if (epoch !== roomEpoch || seat) return;
    $("onlineEntryStatus").textContent = forceRelay
      ? "Connecting via relay…"
      : peerUnavailable
        ? "Checking relay for the room…"
        : "Direct link blocked — connecting via relay…";
    await joinTransport(name, code, token, handlers => Peer.connectRelay(code, roomProtocol, handlers), () => {}, peerUnavailable ? 6_000 : 12_000,
      peerUnavailable
        ? "Room not found. Check the code and whether the host still has the game open."
        : "Could not reach the host via direct link or relay. Make sure the host still has the game open and try again.");
  }

  function joinTransport(name, code, token, makePipe, closeTransport, connectTimeoutMs = 35_000, timeoutText = "The connection to the host timed out. Keep the host's game open and make sure both players have reloaded the game.") {
    return new Promise((resolve, reject) => {
      const link = { code, fail };
      let opened = false;
      guest = link;
      let timer = setTimeout(() => fail(timeoutText), connectTimeoutMs);
      function fail(text, fromHost = false) {
        if (guest !== link || seat) return;
        guest = undefined;
        clearTimeout(timer);
        link.pipe?.close();
        closeTransport();
        const err = new Error(text);
        if (fromHost) err.fromHost = true;
        reject(err);
      }
      const handlers = {
        open() {
          if (guest !== link) return;
          opened = true;
          clearTimeout(timer);
          $("onlineEntryStatus").textContent = "Connected. Loading the room…";
          timer = setTimeout(() => fail("The host’s browser did not send a room update."), 10_000);
          try { link.pipe.send({ type: "join", name, token }); } catch (error) { fail(error.message); }
        },
        close(reason) {
          if (guest !== link) return;
          if (seat) recoverRoom(reason || "The host disconnected.");
          else fail(reason || "Could not connect to the room.", opened);
        },
        message(message) {
          if (guest !== link) return;
          if (message.type === "seat" && typeof message.token === "string" && /^[0-9a-f]{48}$/.test(message.token)) {
            saveRoomSession({ code, name, token: message.token });
          } else if (message.type === "seat-replaced") {
            disconnect("Your seat was reopened in another tab.");
          } else if (message.type === "kicked") {
            if (seat) disconnect("The host removed you from the lobby.");
            else fail("The host removed you from the lobby.", true);
          } else if (message.type === "profile-request" && room?.phase === "lobby") {
            try { link.pipe.send({ type: "profile", id: message.id, profile: profile() }); }
            catch { status("Could not send your profile."); }
          } else if (message.type === "profile-error" && room?.phase === "lobby") {
            status(message.text);
          } else if (message.type === "profile-update" && seat) {
            receiveProfileUpdate(message);
          } else if (message.type === "profile-update-error" && room?.phase === "lobby") {
            showProfileUpdateError(message.name, message.text);
          } else if (message.type === "ack" && pendingRequest?.id === message.id) {
            cancelRequest(undefined, message.result);
          } else if (message.type === "ink" && seat) {
            doodle.drawLive(message);
          } else if (message.type === "emote" && seat) {
            showEmote(message.player, message.emote);
          } else if (message.type === "error") {
            if (!seat) fail(message.text, true);
            else if (pendingRequest?.id === message.id) cancelRequest(message.text);
          } else if (message.type === "drawing-part") {
            receiveDrawingPart(link, message);
            if (!seat) {
              clearTimeout(timer);
              timer = setTimeout(() => fail("The host's browser did not finish sending the drawings."), 10_000);
            }
          } else if (message.type === "state" && message.state?.code === code) {
            const incoming = message.state;
            if (message.drawingParts && incoming.doodle && link.drawings?.revision === incoming.revision) {
              const lists = link.drawings.lists;
              incoming.doodle.ownStrokes = lists.get(null);
              incoming.doodle.drawings = Object.fromEntries([...lists].filter(([id]) => id !== null));
            }
            link.drawings = undefined;
            if (!seat) {
              clearTimeout(timer);
              seat = { host: false };
              setRoomUI(true);
              resolve();
            }
            receive(incoming);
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

  async function restoreRoom(saved) {
    const host = saved.host === true;
    const code = host ? saved.room?.code : saved.code;
    if (!/^\d{6}$/.test(code || "") || (host && Date.now() - saved.savedAt > 90_000)) {
      saveRoomSession(null);
      return;
    }
    screen("onlineScreen");
    status("Rejoining your seat…");
    const epoch = ++roomEpoch;
    for (let attempt = 0; attempt < 6 && epoch === roomEpoch; attempt++) {
      try {
        if (!host) await joinPeer(saved.name, code, epoch, saved.token);
        else {
          const previous = saved.room;
          const player = previous.players.find(member => member.id === previous.host);
          if (!player) throw new Error("The saved host seat is missing.");
          const peer = await Peer.open(Peer.roomId(code));
          if (epoch !== roomEpoch) { peer.destroy(); return; }
          for (const member of previous.players) Room.reserveSeat(previous, member, saved.savedAt);
          Room.expireReservedSeats(previous);
          Room.tick(previous);
          attachHost(peer, { room: previous, player });
        }
        if (seat) status();
        return;
      } catch (error) {
        if (error.message === roomVersionError) {
          disconnect(error.message, true);
          return;
        }
        if (error.message === "Your saved seat has expired.") break;
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
      }
    }
    if (epoch === roomEpoch) disconnect("Could not restore your seat. Join or host a new room to play.");
  }

  function recoverRoom(reason) {
    checkpointHost();
    const saved = readRoomSession();
    disconnect(reason, Boolean(saved));
    if (saved) restoreRoom(saved);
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

  function inviteLink() {
    const url = new URL(location.href);
    url.search = "";
    url.hash = "";
    url.searchParams.set("room", room.code);
    return url.href;
  }

  function showInvite() {
    if (!isHost()) return;
    const link = inviteLink();
    $("inviteUrl").href = link;
    const hasQr = window.PokedexInviteQR.draw($("inviteQr"), link);
    $("inviteQr").classList.toggle("hide", !hasQr);
    $("inviteQrUnavailable").classList.toggle("hide", hasQr);
  }

  function showEmote(id, emote) {
    const player = room?.players.find(member => member.id === id);
    const info = window.PokedexEmotes.resolve(emote);
    if (!player || !info) return;
    const stream = $("emoteStream");
    const card = document.createElement("div");
    card.className = "emote-pop";
    const picture = document.createElement("img");
    picture.src = info.src;
    picture.alt = info.name;
    const name = document.createElement("span");
    name.textContent = player.name;
    card.append(picture, name);
    while (stream.children.length >= 3) stream.firstElementChild.remove();
    stream.append(card);
    setTimeout(() => card.remove(), 3000);
  }

  function relayEmote(player, emote) {
    const now = Date.now();
    if (player.departed || now - (player.lastEmote ?? -Infinity) < 900 || !window.PokedexEmotes.resolve(emote)) return;
    player.lastEmote = now;
    showEmote(player.id, emote);
    for (const link of links) {
      if (!link.member) continue;
      try { link.pipe.send({ type: "emote", player: player.id, emote }); } catch { continue; }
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
    const roster = playPokemonRoster(state.larpLevel);
    if (Room.doodleModes.has(kind)) {
      const pool = [...new Map(roster.map(p => [p.display, p])).values()];
      if (kind === "draw-battle") {
        const pokemon = rand(pool);
        return { options: [pokemon.display], pokemonId: pokemon.id };
      }
      const members = kind === Room.phoneMode ? state.players.filter(player => !player.departed) : [];
      const count = Room.doodleChoiceCount * (members.length || 1);
      if (pool.length < count) throw new Error("The Pokémon roster is too small.");
      const takeChoice = () => pool.splice(Math.floor(Math.random() * pool.length), 1)[0];
      if (kind === Room.phoneMode) {
        const offers = Object.fromEntries(members.map(({ id }) => [id,
          Array.from({ length: Room.doodleChoiceCount }, () => {
            const pokemon = takeChoice();
            return { name: pokemon.display, id: pokemon.id };
          })]));
        return { offers };
      }
      const options = Array.from({ length: count }, takeChoice);
      return { options: options.map(pokemon => pokemon.display), pokemonIds: options.map(pokemon => pokemon.id) };
    }
    if (kind === "line") {
      const lineRound = await chooseLineRound(roster);
      if (!lineRound) throw new Error("Could not trace a Pokémon for Line mode.");
      return {
        clue: { line: lineRound.lineData },
        answer: { id: lineRound.pokemon.id, speciesId: lineRound.pokemon.speciesId, sprite: lineRound.pokemon.sprite }
      };
    }
    const session = { kind, current: kind === "shiny" ? null : await prepareQuizPokemon(roster, kind, state.settings.choices) };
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
        if (state.settings.choices && !await secondaryShinyColour(shiny)) continue;
        session.current = p;
        session.shinyRound = shiny;
        Object.assign(clue, { title: p.display, image: shiny.regular, colour: shiny.regularColour, marker: shiny.marker });
        Object.assign(answer, { shiny: shiny.shiny, colour: shiny.shinyColour, marker: shiny.shinyMarker });
        break;
      }
      if (!answer.colour) throw new Error("Shiny artwork could not be loaded.");
    } else if (NUMERIC_MODES.has(kind)) {
      Object.assign(clue, { title: p.display, image: p.sprite });
      if (kind === "all") answer.stats = STAT_KEYS.map(key => p.stats[key]);
      else {
        answer.target = classicTarget(session);
        clue.label = answer.target.label;
      }
    } else if (kind === "shadow") {
      const image = p.spriteImage || await loadImage(p.sprite);
      const { canvas, ctx, size } = drawPokemonToCanvas(image);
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
      Object.assign(clue, { stats: p.stats, total: p.total, height: p.height, weight: p.weight, region: p.region });
    }
    Object.assign(answer, { id: p.id, speciesId: p.speciesId, sprite: p.sprite });
    const answerChoices = state.settings.choices ? await buildAnswerChoices(session, state.settings.choices.count, roster) : undefined;
    return { clue, answer, questions, answerChoices };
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

  async function prepareRaceClue() {
    const race = room?.race;
    const current = authority;
    if (!race?.request || !current) return;
    const { index, mode } = race.request;
    const key = `${race.id}:${index}`;
    if (preparing === key) return;
    preparing = key;
    try {
      const data = await makeClue({ mode, settings: room.settings, larpLevel: room.larpLevel });
      if (authority !== current || room?.race?.id !== race.id) return;
      Room.act(current.room, current.player, { action: "race-clue", sequence: race.id, index, ...data });
      publish();
    } catch (error) {
      if (authority !== current || room?.race?.id !== race.id) return;
      if (room.revision !== current.room.revision) publish();
      if (!room?.race || room.race.id !== race.id) return;
      if (room.phase === "preparing") status(`${error.message} Retrying.`);
      setTimeout(() => {
        if (authority !== current || room?.race?.id !== race.id || preparing !== key) return;
        preparing = undefined;
        prepareRaceClue();
      }, 2000);
    }
  }

  function showRace(changed) {
    const { viewing, spectating } = room.race;
    const player = room.players.find(candidate => candidate.id === viewing);
    if (spectating) {
      const select = $("spectatorPlayer");
      const survivors = room.players.filter(candidate => !candidate.departed && candidate.lives !== 0);
      const optionsChanged = select.options.length !== survivors.length || survivors.some((candidate, index) =>
        select.options[index].value !== candidate.id || select.options[index].text !== candidate.name);
      if (optionsChanged) select.replaceChildren(...survivors.map(candidate => new Option(candidate.name, candidate.id)));
      select.value = viewing;
    }
    if (room.phase === "preparing") {
      if (currentScreen() !== "gameScreen") {
        $("doodlePanel").classList.add("hide");
        $("quizLayout").classList.add("hide");
        $("onlinePhase").classList.add("hide");
        $("roundTitle").textContent = `Round ${room.number}`;
        $("turnStatus").textContent = "";
        showRoundMode(null);
        screen("gameScreen");
      }
      game = { players: room.players, active: -1, awaitingNext: true, roundResults: [],
        hyperClockOffset: Date.now() - room.serverNow, survivalTimerPlayer: viewing };
      renderHud();
    } else {
      $("doodlePanel").classList.add("hide");
      $("quizLayout").classList.remove("hide");
      if (changed) status();
      showRound(changed);
    }
    if (spectating) $("turnStatus").textContent = `Spectating ${player.name}`;
  }

  function safeImage(value) {
    return typeof value === "string" && (
      /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value) ||
      /^https:\/\/raw\.githubusercontent\.com\/PokeAPI\/sprites\/[\w./-]+\.png$/i.test(value)
    ) ? value : PLACEHOLDER_SPRITE;
  }

  function addArtworkFallback(image) {
    image.addEventListener("error", () => {
      const source = image.getAttribute("src");
      if (source === PLACEHOLDER_SPRITE) return;
      const pixel = source.replace(/\/other\/official-artwork\/(?=\d+\.png$)/i, "/");
      image.src = pixel === source ? PLACEHOLDER_SPRITE : pixel;
    });
  }

  function safeColour(value) {
    return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value) ? value : "#808080";
  }

  function showPrompt() {
    const { clue, mode } = room;
    if (mode === "line") {
      const key = `online:${room.sequence}`;
      const lineState = room.line;
      if (linePlayerKey !== key || !linePlayer) {
        destroyLinePlayer();
        linePlayerKey = key;
        if (lineState?.animation) {
          const offset = room.serverNow === undefined ? 0 : Date.now() - room.serverNow;
          const elapsedMs = Math.max(0, (Date.now() - offset) - lineState.startedAt);
          const startMs = performance.now() - elapsedMs;
          linePlayer = window.PokedexLine.createLinePlayer($("prompt"), clue.line, {
            continuous: true,
            startMs,
            onTick(elapsed) {
              if (!room || room.mode !== "line" || !room.line?.animation) return;
              if (room.phase === "reveal") {
                linePlayer?.setBadge("");
              } else if (room.line.solved) {
                linePlayer?.setBadge(`Solved · +${room.line.solvedPoints} pts`);
              } else if (room.phase === "line-final") {
                linePlayer?.setBadge("Final guess · 60 pts");
              } else {
                const pts = lineAnimationScore(elapsed * 1000, room.line.decayStartMs, room.line.totalDurationMs);
                linePlayer?.setBadge(`Now: ${pts} pts`);
              }
            }
          });
        } else {
          linePlayer = window.PokedexLine.createLinePlayer($("prompt"), clue.line, {
            continuous: false,
            pips: lineState?.pips
          });
          if (lineState?.stage > 0) linePlayer.setStep(lineState.stage, lineState.pips);
        }
      }
      if (room.phase === "reveal") {
        linePlayer.playFinale(lineState?.pips);
        linePlayer.setBadge("");
      } else if (lineState?.animation) {
        if (lineState.solved) linePlayer.setBadge(`Solved · +${lineState.solvedPoints} pts`);
        else if (room.phase === "line-final") linePlayer.setBadge("Final guess · 60 pts");
      } else if (lineState) {
        linePlayer.setStep(lineState.stage, lineState.pips);
      }
      return;
    }
    destroyLinePlayer();
    if (mode === "question") {
      const { history, finalTurn, firstSolver } = room.questions;
      const solver = room.players.find(player => player.id === firstSolver);
      const pattern = [...history].reverse().find(hint => hint.startsWith("Name letters: "));
      $("prompt").innerHTML = `<div><h2>Question mode</h2>
        <div class="big-number">${escapeHtml(pattern ? pattern.slice(14, -1) : String(clue.pattern))}</div>
        ${finalTurn && room.phase === "guessing" ? `<p><strong>${escapeHtml(solver?.name || "A player")} guessed correctly.</strong> Everyone else gets one final guess.</p>` : ""}
        <p>${history.length} clues used</p><ul>${history.map(hint => `<li>${escapeHtml(hint)}</li>`).join("")}</ul></div>`;
      return;
    }
    if (mode === "shiny") {
      renderShinyClue(safeImage(clue.image), String(clue.title || ""), clue.marker, safeColour(clue.colour));
    } else if (mode === "number") {
      $("prompt").innerHTML = `<div class="big-number">#${String(Number(clue.number)).padStart(4, "0")}</div>`;
    } else if (mode === "description") {
      const text = document.createElement("div");
      text.className = "description";
      text.textContent = String(clue.description);
      $("prompt").replaceChildren(text);
    } else if (mode === "stats") {
      const stats = Object.fromEntries(STAT_KEYS.map(stat => [stat, Number(clue.stats?.[stat])]));
      $("prompt").innerHTML = `<div>${statBars({ stats })}<p>Total ${Number(clue.total)} · ${Number(clue.height)} m ·
        ${Number(clue.weight)} kg · ${escapeHtml(String(clue.region || "Unknown"))}</p></div>`;
    } else {
      const name = String(clue.title || "");
      const title = escapeHtml(name);
      const stage = mode === "shadow" ? " shadow" : mode === "pixel" ? " pixel" : "";
      $("prompt").innerHTML = `<div class="sprite-clue"><div class="sprite-stage${stage}">
        ${markedSprite(safeImage(clue.image), name || "Pokémon clue", null)}</div>
        ${title ? `<h2>${title}</h2>` : ""}</div>`;
      if (NUMERIC_MODES.has(mode)) addArtworkFallback($("prompt").querySelector(".sprite-stage img"));
    }
  }

  function showQuestionControls() {
    if (room?.phase !== "guessing" || room.mode !== "question" || game?.awaitingNext) return;
    const { used, limits, history, finalTurn } = room.questions;
    const forced = Boolean(finalTurn) || history.length >= 9 || QUESTION_DEFS.every(q => (used[q.id] || 0) >= limits[q.id]);
    const actionSelect = $("questionAction");
    if (forced) actionSelect.value = "guess";
    actionSelect.disabled = forced;
    const isGuess = actionSelect.value === "guess";
    $("questionAnswer").classList.remove("hide");
    $("questionChoiceWrap").classList.toggle("hide", isGuess);
    renderMultipleChoices(isGuess && Boolean(game.answerChoices));
    $("nameAnswer").classList.toggle("hide", !isGuess || Boolean(game.answerChoices));
    $("submitAnswer").textContent = finalTurn ? "Submit final guess" : isGuess ? "Submit guess" : "Ask question";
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
      shownLineStage = undefined;
      selectedPokemon = null;
      $("pokemonSearch").value = "";
      $("pokemonSearch").placeholder = room.mode === "number" ? "Search by Pokémon name" : "Search by Pokémon name or Pokédex number";
      $("suggestions").classList.remove("active");
      $("questionAction").value = "question";
      $("skipRound").textContent = "Skip round";
      renderLineHistory([]);
      if (currentScreen() !== "gameScreen") screen("gameScreen");
      else resetCompactGameScroll();
    }
    const active = room.players.findIndex(player => player.id === room.me);
    const player = room.players[active];
    const locked = room.answered.includes(room.me);
    const isQuestion = room.mode === "question";
    const isLine = room.mode === "line";
    const lineState = room.line;
    const questionFinal = Boolean(room.questions?.finalTurn);
    if (reset || (isQuestion && (questionFinal !== game?.questionFinal || game?.players[game.active]?.id !== room.questions.active))) {
      $("multipleChoiceAnswer").replaceChildren();
    }
    if (questionFinal && !game?.questionFinal) {
      selectedPokemon = null;
      $("pokemonSearch").value = "";
      $("suggestions").classList.remove("active");
    }
    if (isLine && lineState) {
      const stageKey = lineState.animation ? room.phase : lineState.stage;
      if (shownLineStage !== stageKey) {
        shownLineStage = stageKey;
        selectedPokemon = null;
        $("pokemonSearch").value = "";
        $("suggestions").classList.remove("active");
      }
    }
    const canAnswer = isLine && lineState
      ? player.lives !== 0 && !room.race?.spectating && !lineState.solved && (
          lineState.animation
            ? (room.phase === "guessing" || (room.phase === "line-final" && !lineState.finalUsed))
            : (room.phase === "guessing" && !lineState.movedThisStage)
        )
      : room.phase === "guessing" && !locked && player.lives !== 0 && !room.race?.spectating && (!isQuestion || room.questions.active === room.me);
    const canAdvance = room.race ? !room.race.spectating : isHost();
    const targetLabel = String(room.clue.label || "");
    game = {
      kind: room.mode, flow: NUMERIC_MODES.has(room.mode) ? "classic" : "guess",
      animationMode: Boolean(isLine && lineState?.animation),
      roster: playPokemonRoster(room.larpLevel),
      players: room.players.map(p => ({ ...p, lives: p.lives === null ? Infinity : p.lives })),
      hyperClockOffset: room.serverNow === undefined ? 0 : Date.now() - room.serverNow,
      survivalTimerPlayer: room.race?.viewing,
      active: isQuestion ? room.players.findIndex(p => p.id === room.questions.active) : active,
      awaitingNext: isQuestion ? room.phase !== "guessing" : !canAnswer,
      onlineCanAnswer: canAnswer,
      answerChoices: room.answerChoices,
      questionFinal,
      onlineTarget: { label: escapeHtml(targetLabel) },
      roundResults: room.answered.map(id => ({ playerIndex: room.players.findIndex(p => p.id === id) }))
    };
    const stat = room.mode === "best" ? targetLabel.replace(BEST_STAT_LABEL_PREFIX, "") : targetLabel;
    if (isLine && lineState) {
      if (room.phase === "reveal") {
        $("roundMeta").textContent = "Round complete.";
      } else if (lineState.animation) {
        $("roundMeta").textContent = room.phase === "line-final"
          ? "Animation finished! One final guess for 60 points (wrong loses a life)."
          : "Animation mode — guess anytime with unlimited tries for speed points (up to 150).";
      } else {
        $("roundMeta").textContent = `Mini-round ${lineState.stage + 1} of 5 · Worth ${lineStageScore(lineState.stage)} points`;
      }
    } else {
      $("roundMeta").textContent = roundPromptText(room.mode, stat);
    }
    renderHud();
    if (reset || changed || room.mode === "question" || isLine) showPrompt();
    if (reset) {
      for (const id of answerFields) $(id).classList.add("hide");
      $("submitAnswer").textContent = "Submit guess";
      $("submitAnswer").classList.toggle("hide", !canAnswer);
      if (canAnswer && room.mode !== "question") renderAnswerControls();
    }
    if (!canAnswer) {
      for (const id of answerFields) $(id).classList.add("hide");
      $("suggestions").classList.remove("active");
    } else if (room.mode === "question") {
      showQuestionControls();
    } else if (isLine) {
      for (const id of ["classicAnswer", "shinyAnswer", "questionAnswer", "multipleChoiceAnswer", "endLineRound"]) $(id).classList.add("hide");
      $("nameAnswer").classList.remove("hide");
      $("submitAnswer").textContent = room.phase === "line-final" ? "Submit final guess" : "Guess";
    }
    if (canAnswer) $("submitAnswer").classList.remove("hide");
    $("submitAnswer").disabled = !canAnswer;
    const canLineSkip = isLine && lineState && !lineState.animation && room.phase === "guessing" && canAnswer;
    $("skipRound").textContent = canLineSkip ? "Skip" : "Skip round";
    $("skipRound").classList.toggle("hide", !(canLineSkip || (canAnswer && room.race)));
    $("nextRound").classList.toggle("hide", room.phase !== "reveal" || !canAdvance);
    if (isLine && lineState && room.phase !== "reveal") {
      const showBy = room.players.length > 1;
      const wrongItems = (lineState.wrongGuesses || []).map(item => ({
        name: pokedex.find(p => p.id === item.id)?.display || `#${item.speciesId}`,
        by: showBy && item.playerId ? room.players.find(p => p.id === item.playerId)?.name : undefined
      }));
      renderLineHistory(wrongItems);
    } else {
      renderLineHistory([]);
    }
    if (room.phase === "reveal") {
      $("nextRound").textContent = room.last ? "View results" : "Next question";
      $("turnStatus").textContent = canAdvance ? "" : "Waiting for the host.";
      reveal();
    } else if (isLine && lineState) {
      if (lineState.solved) {
        $("feedback").innerHTML = `<strong>Correct! +${lineState.solvedPoints} pts</strong><p class="result-message">${escapeHtml(waitingText(room.players, room.waitingFor) || "Waiting for the round to finish.")}</p>`;
        $("feedback").classList.remove("hide");
      } else if (!lineState.animation && lineState.movedThisStage) {
        const moveMsg = lineState.lastStageMove === "skip" ? "You skipped this mini-round." : "Wrong guess on this mini-round.";
        $("feedback").innerHTML = `<strong>${moveMsg}</strong><p class="result-message">${escapeHtml(waitingText(room.players, room.waitingFor) || "Advancing…")}</p>`;
        $("feedback").classList.remove("hide");
      } else if (lineState.animation && room.phase === "line-final" && lineState.finalUsed) {
        $("feedback").innerHTML = `<strong>Final guess locked</strong><p class="result-message">${escapeHtml(waitingText(room.players, room.waitingFor) || "Waiting for other players.")}</p>`;
        $("feedback").classList.remove("hide");
      } else if (!(lineState.animation && room.phase === "guessing" && $("feedback").dataset.lineWrong === String(room.sequence))) {
        $("feedback").classList.add("hide");
        delete $("feedback").dataset.lineWrong;
      }
      $("turnStatus").textContent = canAnswer
        ? (room.phase === "line-final" ? "Your final guess" : "")
        : waitingText(room.players, room.waitingFor) || (player.lives === 0 ? "Watching the round" : lineState.solved ? "Solved" : "Waiting");
    } else {
      $("feedback").classList.add("hide");
      const current = room.players.find(p => p.id === room.questions?.active);
      $("turnStatus").textContent = canAnswer ? (questionFinal ? "Your final guess" : "")
        : isQuestion ? waitingText(room.players, current ? [current.id] : []) || "Waiting for the next turn"
          : waitingText(room.players, room.waitingFor) || (player.lives === 0 ? "Watching the round" : "Guess locked");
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
    const ranked = [...room.results].sort((a, b) => b.points - a.points);
    const bestPoints = ranked[0]?.points;
    const topNames = bestPoints > 0 ? ranked.filter(result => result.points === bestPoints)
      .map(result => room.players.find(player => player.id === result.id)?.name).filter(Boolean) : [];
    $("feedback").innerHTML = `<div class="round-result">
      <div class="answer-reveal">${markedSprite(image, name, room.answer.marker)}<div><h3>${label}</h3>${actual}</div></div>
      ${topNames.length ? `<p class="round-highlight"><strong>Round best</strong> ${escapeHtml(topNames.join(", "))} · ${bestPoints} pts</p>` : ""}
      <ul class="answer-list result-list">${ranked.map(result => {
        const player = room.players.find(p => p.id === result.id);
        const guess = result.guess;
        const guessLabel = result.skipped ? "Skipped this round" : result.timedOut ? "Time ran out" : guess == null ? "No guess" : typeof guess === "string" ? guess : typeof guess === "number" ? round(guess)
          : Array.isArray(guess) ? guess.map(round).join(" · ") : pokedex.find(p => p.id === guess.id)?.display || `#${guess.speciesId}`;
        const lineDetail = room.mode === "line" && result.points > 0
          ? result.finalGuess ? "<p>Solved on the final guess.</p>"
            : result.stage !== undefined ? `<p>Solved on mini-round ${result.stage + 1} of 5.</p>`
            : result.elapsedMs !== undefined ? `<p>Solved in ${(result.elapsedMs / 1000).toFixed(1)}s.</p>` : ""
          : "";
        return `<li class="answer-row"><div class="result-line"><strong>${avatarMarkup(player)}${escapeHtml(player.name)}</strong>
          ${result.lostLife && result.points === 0 ? "" : `<span class="result-points">+${result.points} pts</span>`}
          ${result.lostLife ? '<span class="result-life">-1 life</span>' : ""}</div>
          ${lineDetail || (result.skipped ? "<p>Skipped this round.</p>" : result.timedOut ? "<p>Time ran out.</p>" : room.mode === "shiny" ? `<p>Picked colour ${colourSwatch(safeColour(guess))}</p>`
            : `<p>Guess: ${escapeHtml(String(guessLabel))}</p>`)}
          ${result.paralyzed ? "<p>Paralysis halved the points for this answer.</p>" : ""}</li>`;
      }).join("")}</ul></div>`;
    if (room.mode !== "shiny") addArtworkFallback($("feedback").querySelector(".answer-reveal img"));
    $("feedback").classList.remove("hide");
  }

  function showFinal() {
    doodle.reset();
    game = undefined;
    const phone = room.matchMode === Room.phoneMode;
    const players = phone ? [] : room.players.filter(player => room.finishers?.includes(player.id) ?? !player.departed).sort(hyperDemon.compareResults);
    const winners = players.filter(player => hyperDemon.compareResults(player, players[0]) === 0);
    $("gameOverTitle").textContent = phone ? "Gartic Phone ended" : "Group recap";
    if (phone) $("onlineRecap").classList.add("hide");
    else renderRecap(winners);
    renderSurvivalGraph(phone ? [] : room.players);
    $("finalScores").innerHTML = players.map(player =>
      `<div class="answer-row"${winners.includes(player) ? ' data-player-glow="leader"' : ""}><div class="result-line"><strong>${avatarMarkup(player)}${escapeHtml(player.name)}${winners.includes(player) ? `${winnerCrown("Winner")} · Winner` : ""}</strong>
        <span class="result-points">${player.score} pts</span></div>${player.hyper ? `<p class="result-message">${survivalSummary(player)}</p>` : ""}</div>`).join("");
    for (const id of ["playAgain", "anotherMode"]) $(id).classList.toggle("hide", !isHost());
    screen("gameOverScreen");
    if (!isHost()) status("Waiting for the host to start another game.");
  }

  function rememberRound() {
    const results = room.doodle?.results ?? room.results ?? [];
    const best = [...results].sort((a, b) => b.points - a.points)[0];
    const artId = room.mode === "gartic" ? room.doodle.drawer : room.doodle?.gallery?.[0];
    recap.set(room.sequence, { number: room.number, best, art: room.doodle?.drawings?.[artId], prompt: room.doodle?.prompt });
  }

  function renderRecap(winners) {
    const highlights = [...recap.values()];
    const highlight = highlights.filter(entry => entry.best?.points > 0).sort((a, b) => b.best.points - a.best.points)[0];
    const picture = [...highlights].reverse().find(entry => entry.art?.length);
    const name = room.players.find(player => player.id === highlight?.best.id)?.name;
    const panel = $("onlineRecap");
    panel.innerHTML = `<div class="recap-grid"><div><strong>${winners.length === 1 ? "Winner" : "Joint winners"}</strong>
      <span>${escapeHtml(winners.map(player => player.name).join(", "))}</span></div><div><strong>Rounds revealed</strong><span>${highlights.length}</span></div>
      ${highlight ? `<div><strong>${room.matchMode === "shiny" ? "Closest Shiny guess" : "Biggest round score"}</strong><span>${escapeHtml(name || "Player")} · ${highlight.best.points} pts · Round ${highlight.number}</span></div>` : ""}</div>
      ${picture ? `<div class="recap-art"><strong>${escapeHtml(picture.prompt)} · Round ${picture.number}</strong><canvas class="doodle-canvas" width="640" height="400" aria-label="Drawing from the game"></canvas></div>` : ""}`;
    if (picture) window.PokedexDoodle.paint(panel.querySelector("canvas"), picture.art);
    panel.classList.remove("hide");
  }

  async function submit() {
    if (!["guessing", "line-final"].includes(room?.phase) || !game?.onlineCanAnswer || sending) return;
    if (room.mode === "question" && !room.questions.finalTurn && $("questionAction").value === "question") {
      await action("ask", { sequence: room.sequence, question: $("questionChoice").value });
      return;
    }
    let guess;
    let guessedName = "";
    if (game.answerChoices) {
      guess = selectedAnswerChoice();
      if (guess === undefined) return badInput("Select an answer first.");
      if (typeof guess === "object" && !Array.isArray(guess)) guess = { id: guess.id, speciesId: guess.speciesId };
    } else if (room.mode === "shiny") {
      guess = readShinyGuess();
      if (!guess) return invalidShinyGuess();
    } else if (room.mode === "all") {
      const values = [...document.querySelectorAll(".allStat")].map(input => input.valueAsNumber);
      if (values.some(value => !Number.isFinite(value))) return badInput("Enter all six stats.");
      guess = values;
    } else if (game.flow === "classic") {
      guess = $("numericGuess").valueAsNumber;
      if (!Number.isFinite(guess)) return badInput("Enter a numeric guess.");
    } else {
      const pokemon = resolvePokemonGuess();
      if (!pokemon) return badInput("Choose a Pokémon from the search list.");
      guessedName = pokemon.display;
      guess = { id: pokemon.id, speciesId: pokemon.speciesId };
    }
    $("submitAnswer").disabled = true;
    const result = await action("guess", { sequence: room.sequence, guess, phase: room.phase });
    if (result && result.correct === false && room?.mode === "line" && room.line?.animation && room.phase === "guessing") {
      selectedPokemon = null;
      $("pokemonSearch").value = "";
      $("suggestions").classList.remove("active");
      $("feedback").dataset.lineWrong = String(room.sequence);
      $("feedback").textContent = `Wrong (${guessedName}) — try again!`;
      $("feedback").classList.remove("hide");
      $("submitAnswer").disabled = false;
      $("pokemonSearch").focus();
      return;
    }
    if (!result && game?.onlineCanAnswer) {
      $("submitAnswer").disabled = false;
    }
  }

  async function leave() {
    const message = isHost() ? "Close the room for everyone?" : "Leave this room?";
    if (!window.confirm(message)) return;
    if (await action("leave") && seat) disconnect("You left the room.");
  }

  function leaveGame() {
    if (!isHost() || room.phase === "finished" || !(room.doodle || ["preparing", "guessing", "line-final", "reveal"].includes(room.phase))) return;
    if (window.confirm("End this game and show the results? The room will stay open.")) {
      return action("end", { sequence: room.race?.id ?? room.sequence });
    }
  }

  $("hostOnline").addEventListener("click", () => chooseEntry(false));
  $("spectatorPlayer").addEventListener("change", event => action("spectate", { playerId: event.target.value }));
  $("joinOnline").addEventListener("click", () => chooseEntry(true));
  $("onlineEntry").addEventListener("submit", enter);
  $("onlineBack").addEventListener("click", () => { cancelEntry(); status(); });
  $("copyRoomCode").addEventListener("click", copyRoomCode);
  $("copyRoomLink").addEventListener("click", async () => {
    if (!isHost()) return;
    try { await navigator.clipboard.writeText(inviteLink()); status("Invite link copied."); }
    catch { $("roomInvite").open = true; showInvite(); status("Copy the invite link from the QR section."); }
  });
  $("roomInvite").addEventListener("toggle", () => { if ($("roomInvite").open) showInvite(); });
  $("roomEmotes").addEventListener("toggle", () => {
    if (!$("roomEmotes").open) return;
    $("emoteOptions").replaceChildren(...window.PokedexEmotes.equipped().map((emote, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.emoteSlot = index;
      button.setAttribute("aria-label", emote.name);
      const image = document.createElement("img");
      image.alt = "";
      image.src = emote.src;
      button.append(image);
      return button;
    }));
  });
  $("emoteOptions").addEventListener("click", event => {
    const index = event.target.closest("[data-emote-slot]")?.dataset.emoteSlot;
    if (index === undefined || !seat || performance.now() - lastEmote < 900) return;
    const selection = window.PokedexEmotes.equipped()[Number(index)];
    if (!selection) return;
    const emote = selection.src.startsWith("data:") ? selection.src : selection.id;
    lastEmote = performance.now();
    $("roomEmotes").open = false;
    if (authority) relayEmote(authority.player, emote);
    else try { guest.pipe.send({ type: "emote", emote }); } catch (error) { status(error.message); }
  });
  $("onlineRename").addEventListener("submit", event => event.preventDefault());
  $("onlineLarpMeterLevel").addEventListener("change", event => {
    if (isHost() && room.phase === "lobby") action("larp-level", { level: readLarpLevel(event.target) });
  });
  $("lobbyName").addEventListener("input", queueNameUpdate);
  $("lobbyName").addEventListener("compositionend", queueNameUpdate);
  $("startOnline").addEventListener("click", startWithProfiles);
  $("leaveOnline").addEventListener("click", leave);
  $("leaveOnlineResult").addEventListener("click", leave);
  $("leaveRoomHeader").addEventListener("click", leave);
  $("leaderboardButton").addEventListener("click", event => {
    if (!seat) return;
    event.stopPropagation();
    screen("leaderboardScreen");
    standings();
  });
  $("leaderboardBack").addEventListener("click", event => {
    if (!seat) return;
    event.stopPropagation();
    if (room?.phase === "modes") {
      screen("modesScreen");
      $("leaderboardButton").classList.remove("hide");
    }
  });

  window.OnlineGame = {
    active: () => Boolean(seat), isHost, canDoodle, leaveGame, submit, showQuestionControls, avatarMarkup, updateCounterHud,
    skip: () => game?.onlineCanAnswer && action("skip", { sequence: room.sequence }),
    setup: () => {
      const weights = room?.matchMode === "marathon" ? readMarathonWeights() : undefined;
      if (room?.matchMode === "marathon" && !weights) return;
      const choices = readChoiceSettings();
      if (choices && !choices.players.length) {
        $("choicePlayerError").classList.remove("hide");
        $("choicePlayers").querySelector("input")?.focus();
        return;
      }
      const referencePlayers = readReferencePlayers();
      if (referencePlayers && !referencePlayers.length) {
        $("referencePlayerError").classList.remove("hide");
        $("referencePlayers").querySelector("input")?.focus();
        return;
      }
      return action("setup", { lives: $("startingLives").disabled ? undefined : $("startingLives").valueAsNumber,
        rounds: $("roundLimit").disabled ? 0 : $("roundLimit").valueAsNumber,
        turnSeconds: $("turnSeconds").disabled ? 0 : $("turnSeconds").valueAsNumber, marathonWeights: weights, modifiers: readMarathonModifiers(),
        spamMinutes: $("spamMinutes").disabled ? undefined : $("spamMinutes").valueAsNumber, choices, referencePlayers });
    },
    mode: (mode, stats) => action("mode", { mode, stats }),
    voteForMode: mode => room?.phase === "modes" && !isHost() && action("mode-vote", { mode }),
    backToLobby: () => isHost() && window.confirm("Go back to the online lobby?") && action("lobby"),
    backToModes: async destination => {
      if (isHost() && await action("modes") && room?.phase === "modes") screen(destination);
    },
    next: () => room?.phase === "reveal" && (room.race ? !room.race.spectating : isHost()) && action("next", { sequence: room.sequence }),
    leaveResults: destination => isHost() && action(destination === "replay" ? "again" : "modes")
  };

  const invitedRoom = new URLSearchParams(location.search).get("room");
  const saved = readRoomSession();
  const savedCode = saved?.host ? saved.room?.code : saved?.code;
  if (saved && (!invitedRoom || savedCode === invitedRoom)) restoreRoom(saved);
  else if (/^\d{6}$/.test(invitedRoom || "")) {
    screen("onlineScreen");
    chooseEntry(true);
    $("joinCode").value = invitedRoom;
  }

  window.addEventListener("pagehide", event => {
    if (event.persisted) return;
    checkpointHost();
    const peer = signaller;
    signaller = undefined;
    peer?.destroy();
  });

})();
