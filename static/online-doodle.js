(() => {
  "use strict";

  const { garticMinimumPoints, inkColours, maxStrokes } = window.PokedexRooms;
  const colourNames = ["Black", "White", "Red", "Orange", "Yellow", "Green", "Blue", "Purple", "Pink", "Brown"];
  const canvasMarkup = `<canvas class="doodle-canvas" width="640" height="400" aria-label="Pokémon drawing"></canvas>`;

  function paint(canvas, strokes) {
    const context = canvas.getContext("2d");
    if (strokes === null) {
      context.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    for (const [colour, size, x, y, xx, yy] of strokes) {
      const fromX = x * canvas.width / 1000;
      const fromY = y * canvas.height / 1000;
      context.beginPath();
      if (x === xx && y === yy) {
        context.fillStyle = inkColours[colour];
        context.arc(fromX, fromY, size / 2, 0, Math.PI * 2);
        context.fill();
      } else {
        context.strokeStyle = inkColours[colour];
        context.lineWidth = size;
        context.lineCap = "round";
        context.moveTo(fromX, fromY);
        context.lineTo(xx * canvas.width / 1000, yy * canvas.height / 1000);
        context.stroke();
      }
    }
  }

  function create({ action, sendInk, status, isHost, waitingText }) {
    const panel = $("doodlePanel");
    let state;
    let view;
    let canvas;
    let pointer;
    let colour = 0;
    let size = 6;
    let batch = [];
    let batchTimer;
    let strokes = [];
    let brushStarts = [];
    let liveStrokes = [];
    let order = [];
    let submitting = false;

    function reset() {
      if (!view) return;
      clearTimeout(batchTimer);
      batchTimer = undefined;
      batch = [];
      order = [];
      strokes = [];
      brushStarts = [];
      liveStrokes = [];
      pointer = canvas = view = state = undefined;
      submitting = false;
      panel.replaceChildren();
    }

    function playerName(id) {
      return state.players.find(player => player.id === id)?.name || "Player";
    }

    function flush() {
      clearTimeout(batchTimer);
      batchTimer = undefined;
      if (!batch.length) return;
      const pending = batch;
      batch = [];
      sendInk(state.sequence, { strokes: pending });
    }

    function bindCanvas() {
      canvas.dataset.editable = "true";
      const undo = $("doodleUndo");
      const position = event => {
        const box = canvas.getBoundingClientRect();
        return [Math.round(1000 * clamp((event.clientX - box.left) / box.width, 0, 1)),
          Math.round(1000 * clamp((event.clientY - box.top) / box.height, 0, 1))];
      };
      const add = (from, to) => {
        if (strokes.length >= maxStrokes) return status("This canvas is full. Undo a stroke or clear it to keep drawing.");
        const stroke = [colour, size, ...from, ...to];
        strokes.push(stroke);
        paint(canvas, [stroke]);
        batch.push(stroke);
        if (batch.length >= 64) flush();
        else batchTimer ??= setTimeout(flush, 40);
      };
      canvas.addEventListener("pointerdown", event => {
        if (event.button !== 0 || pointer || submitting || state.doodle.ready.includes(state.me)) return;
        if (strokes.length >= maxStrokes) return status("This canvas is full. Undo a stroke or clear it to keep drawing.");
        const at = position(event);
        canvas.setPointerCapture(event.pointerId);
        pointer = { id: event.pointerId, at };
        brushStarts.push(strokes.length);
        undo.disabled = true;
        add(at, at);
      });
      canvas.addEventListener("pointermove", event => {
        if (pointer?.id !== event.pointerId || submitting || state.doodle.ready.includes(state.me)) return;
        const at = position(event);
        if (pointer.at[0] === at[0] && pointer.at[1] === at[1]) return;
        add(pointer.at, at);
        pointer.at = at;
      });
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
        canvas.addEventListener(type, event => {
          if (pointer?.id !== event.pointerId) return;
          pointer = undefined;
          flush();
          undo.disabled = !brushStarts.length || state.doodle.ready.includes(state.me);
        });
      }
      panel.querySelector(".doodle-palette").addEventListener("click", event => {
        const button = event.target.closest("[data-ink]");
        if (!button) return;
        colour = Number(button.dataset.ink);
        for (const swatch of panel.querySelectorAll("[data-ink]")) swatch.setAttribute("aria-pressed", String(swatch === button));
      });
      panel.querySelector("#doodleSize").addEventListener("input", event => { size = event.target.valueAsNumber; });
      undo.addEventListener("click", () => {
        if (pointer || !brushStarts.length) return;
        flush();
        strokes.length = brushStarts.pop();
        paint(canvas, null);
        paint(canvas, strokes);
        sendInk(state.sequence, { undoTo: strokes.length });
        undo.disabled = !brushStarts.length;
      });
      panel.querySelector("#doodleClear").addEventListener("click", () => {
        clearTimeout(batchTimer);
        batchTimer = undefined;
        batch = [];
        pointer = undefined;
        strokes = [];
        brushStarts = [];
        undo.disabled = true;
        paint(canvas, null);
        sendInk(state.sequence, { strokes: null });
      });
    }

    async function send(name, details = {}) {
      if (submitting) return false;
      const current = view;
      submitting = true;
      try { return await action(name, { sequence: state.sequence, ...details }); }
      finally { if (view === current) submitting = false; }
    }

    function showDrawing() {
      const { gartic, draw, guess } = permissions();
      const final = state.phase === "final-guess";
      const guessForm = guess ? `<form class="doodle-guess">
          <div class="autocomplete"><input maxlength="80" autocomplete="off" autocapitalize="none" aria-label="Search Pokémon" placeholder="Search by Pokémon name or Pokédex number" required>
          <div class="suggestions"></div></div><button class="primary">${final ? "Submit final guess" : "Guess"}</button>
        </form><p class="doodle-guess-feedback" role="status"></p>` : "";
      const announcement = final && state.doodle.firstGuesser
        ? `<p class="doodle-announcement" role="alert">${escapeHtml(playerName(state.doodle.firstGuesser))} guessed the Pokémon!</p>`
        : "";
      panel.innerHTML = `<h3>${final ? "Final guess" : gartic ? draw ? `Draw ${escapeHtml(state.doodle.prompt)}` : `${escapeHtml(playerName(state.doodle.drawer))} is drawing`
        : `Draw ${escapeHtml(state.doodle.prompt)} from memory`}</h3>
        ${announcement}${final && guess ? `<p>You have one final guess before the timer runs out.</p>${guessForm}` : ""}
        ${gartic && state.doodle.drawer !== state.me && state.doodle.participants.includes(state.me) ? '<p class="doodle-guess-count" role="status"></p>' : ""}
        ${!gartic && !draw ? "<p>Drawings will be revealed when the drawing phase ends.</p>" : canvasMarkup}
        ${draw ? `<div class="doodle-toolbar doodle-palette" aria-label="Drawing colours">${inkColours.map((ink, i) =>
          `<button class="doodle-ink" type="button" data-ink="${i}" style="background:${ink}" aria-label="${colourNames[i]}" aria-pressed="${i === colour}"></button>`).join("")}</div>
          <div class="doodle-toolbar"><label for="doodleSize">Brush size <input id="doodleSize" type="range" min="1" max="40" value="${size}"></label>
          <button id="doodleUndo" type="button" disabled>Undo</button>
          <button id="doodleClear" type="button">Clear</button>${gartic ? "" : '<button class="primary" id="doodleReady" type="button">Ready</button>'}</div>` : ""}
        ${final ? "" : guessForm}`;
      canvas = panel.querySelector("canvas");
      if (draw) {
        strokes = [...(state.doodle.ownStrokes || [])];
        paint(canvas, strokes);
        bindCanvas();
      }
      $("doodleReady")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        flush();
        if (!await send("ready-doodle")) button.disabled = false;
      });
      const form = panel.querySelector("form");
      if (form) bindGuess(form);
    }

    function bindGuess(form) {
      const input = form.querySelector("input");
      const suggestions = form.querySelector(".suggestions");
      const roster = pokedex.filter(pokemon => pokemon.isDefault ?? pokemon.id === pokemon.speciesId);
      input.addEventListener("input", () => renderPokemonSuggestions(suggestions, input.value, roster));
      input.addEventListener("keydown", event => {
        if (event.key === "Escape") suggestions.classList.remove("active");
      });
      suggestions.addEventListener("click", event => {
        const option = event.target.closest(".suggestion");
        if (!option) return;
        const pokemon = roster.find(entry => entry.id === Number(option.dataset.id));
        if (pokemon) input.value = pokemon.display;
        suggestions.classList.remove("active");
      });
      form.addEventListener("submit", async event => {
        event.preventDefault();
        if (submitting) return;
        const value = input.value.trim();
        if (!value) return;
        const number = dexNumberQuery(value);
        const pokemon = number === null ? findPokemonByName(value, roster) : roster.find(entry => entry.speciesId === number);
        suggestions.classList.remove("active");
        const result = await send("guess-doodle", { guess: pokemon?.display || value, phase: state.phase });
        if (form.isConnected && Number.isInteger(result?.attempts)) {
          state.doodle.attempts = result.attempts;
          updateGuessCount();
        }
        if (result?.correct === false && form.isConnected) {
          if (state.phase === "drawing") {
            panel.querySelector(".doodle-guess-feedback").textContent = `"${value}" didn't match. Try again.`;
            input.select();
            input.focus();
          }
        }
      });
    }

    function updateGuessCount() {
      const counter = panel.querySelector(".doodle-guess-count");
      if (!counter) return;
      const attempts = state.doodle.attempts;
      const count = `${attempts} ${attempts === 1 ? "guess" : "guesses"} tried`;
      if (state.phase === "final-guess") {
        const rules = state.doodle.solved ? "You guessed correctly."
          : state.doodle.finalUsed ? "Final guess submitted."
            : `One guess left. A correct guess earns 40% of the round points, with a minimum of ${garticMinimumPoints}.`;
        counter.textContent = `${count} · ${rules}`;
        if (state.doodle.finalUsed) {
          for (const field of panel.querySelectorAll("form input, form button")) field.disabled = true;
        }
      } else {
        const deduction = Math.min(40, Math.max(0, attempts - 1) * 10);
        counter.textContent = deduction ? `${count} · Next guess has a ${deduction}% point deduction` : count;
      }
    }

    function permissions() {
      const gartic = state.mode === "gartic";
      const participating = state.doodle.participants.includes(state.me);
      const drawer = state.doodle.drawer === state.me;
      const draw = state.phase === "drawing" && participating && (!gartic || drawer);
      const guess = participating && gartic && !drawer && !state.doodle.solved && !state.doodle.finalUsed;
      return { gartic, draw, guess };
    }

    function showChoices() {
      const options = state.doodle.options;
      panel.innerHTML = options ? `<h3>Choose a Pokémon to draw</h3><div class="doodle-options">${options.map((name, i) =>
        `<button type="button" data-choice="${i}">${escapeHtml(name)}</button>`).join("")}</div>`
        : `<h3>${escapeHtml(playerName(state.doodle.drawer))} is choosing a Pokémon</h3>`;
      for (const button of panel.querySelectorAll("[data-choice]")) button.addEventListener("click", () => send("pick-doodle", { choice: Number(button.dataset.choice) }));
    }

    function gallery(ids, voting) {
      const anonymous = state.mode === "draw-battle";
      return `<div class="doodle-gallery">${ids.map((id, index) => `<article>${canvasMarkup}
        <strong>${anonymous ? `Drawing ${index + 1}${id === state.doodle.ownDrawing ? " (yours)" : ""}` : escapeHtml(playerName(id))}</strong>
        ${voting && id !== state.doodle.ownDrawing && state.doodle.participants.includes(state.me) ? `<button type="button" data-rank="${id}">Rank this drawing</button>` : ""}</article>`).join("")}</div>`;
    }

    function drawGallery(ids) {
      panel.querySelectorAll(".doodle-gallery canvas").forEach((target, index) => paint(target, state.doodle.drawings?.[ids[index]] || []));
      loadReference();
    }

    function loadReference() {
      const reference = panel.querySelector(".doodle-reference img");
      if (!reference) return;
      const pokemonId = state.doodle.pokemonId;
      reference.addEventListener("error", () => {
        reference.addEventListener("error", () => { reference.src = PLACEHOLDER_SPRITE; }, { once: true });
        reference.src = `${SPRITE_ROOT}${pokemonId}.png`;
      }, { once: true });
      reference.src = `${SPRITE_ROOT}other/official-artwork/${pokemonId}.png`;
    }

    function referenceArtwork() {
      return `<div class="doodle-reference"><img crossorigin="anonymous" alt="Official artwork of ${escapeHtml(state.doodle.prompt)}"></div>`;
    }

    function showPreview() {
      if (state.phase === "countdown") {
        const canSeeSprite = Boolean(state.doodle.previewSpriteId);
        panel.innerHTML = canSeeSprite ? "<h3>Get ready</h3><p>The Pokémon will appear when the countdown ends.</p>"
          : "<h3>Get ready to guess</h3><p>The drawer will preview the Pokémon first.</p>";
        if (!canSeeSprite) return;
        const image = new Image();
        image.crossOrigin = "anonymous";
        image.src = `${SPRITE_ROOT}other/official-artwork/${state.doodle.previewSpriteId}.png`;
      } else if (state.doodle.pokemonId) {
        panel.innerHTML = `<h3>Memorise ${escapeHtml(state.doodle.prompt)}</h3>${referenceArtwork()}`;
        loadReference();
      } else panel.innerHTML = "<h3>The drawer is studying the Pokémon</h3>";
    }

    function showRanking(ids) {
      panel.innerHTML = `<h3>Rank drawings of ${escapeHtml(state.doodle.prompt)}</h3>${referenceArtwork()}
        <p>Select the other drawings in order, starting with your favourite.</p>${gallery(ids, true)}
        <div class="doodle-toolbar"><button id="clearRanks" type="button">Reset ranking</button>
        <button id="submitRanks" class="primary" type="button">Submit ranking</button></div>`;
      drawGallery(ids);
      for (const button of panel.querySelectorAll("[data-rank]")) button.addEventListener("click", () => {
        order.push(button.dataset.rank);
        updateRanking();
      });
      $("clearRanks").addEventListener("click", () => { order = []; updateRanking(); });
      $("submitRanks").addEventListener("click", async () => {
        $("submitRanks").disabled = true;
        await send("rank-doodle", { order: [...order] });
        if (state?.phase === "ranking") updateRanking();
      });
    }

    function updateRanking() {
      const voted = state.doodle.voted.includes(state.me);
      const buttons = [...panel.querySelectorAll("[data-rank]")];
      for (const button of buttons) {
        const rank = order.indexOf(button.dataset.rank) + 1;
        button.textContent = rank ? `Rank ${rank}` : voted ? "Ranking locked" : `Give rank ${order.length + 1}`;
        button.disabled = voted || Boolean(rank);
      }
      $("clearRanks").disabled = voted || !order.length;
      $("submitRanks").disabled = voted || !buttons.length || order.length !== buttons.length;
      $("submitRanks").textContent = voted ? "Ranking submitted" : "Submit ranking";
    }

    function showReveal() {
      const { gartic } = permissions();
      const ids = gartic ? [state.doodle.drawer] : state.doodle.gallery;
      panel.innerHTML = `<h3>${escapeHtml(state.doodle.prompt)}</h3>${gartic ? "" : referenceArtwork()}
        ${ids.length ? `<div>${canvasMarkup}</div><div class="reveal-controls">
          <button type="button" id="previousDrawing" ${ids.length < 2 ? "hidden" : ""}>Previous</button>
          <output id="drawingCaption" aria-live="polite"></output>
          <button type="button" id="nextDrawing" ${ids.length < 2 ? "hidden" : ""}>Next drawing</button>
        </div>` : ""}
        ${gartic ? `<p>${state.doodle.results.length > 1 ? `${state.doodle.results.length - 1} correct ${state.doodle.results.length === 2 ? "guess" : "guesses"}` : "No correct guess."}</p>` : ""}
        <ul class="answer-list result-list">${state.doodle.results.map(result => `<li class="answer-row"><div class="result-line">
          <strong>${escapeHtml(playerName(result.id))}</strong>${result.points ? `<span class="result-points">+${result.points} pts</span>` : ""}
          ${result.lostLife ? '<span class="result-life">−1 life</span>' : ""}${result.skipped ? '<span>Skipped</span>' : ""}</div></li>`).join("")}</ul>
        ${isHost() ? `<button class="primary" id="doodleNext" type="button">${state.last ? "View results" : "Next round"}</button>` : ""}`;
      loadReference();
      if (ids.length) {
        const picture = panel.querySelector("canvas");
        let index = 0;
        function showDrawingAt(position) {
          index = position;
          const id = ids[index];
          paint(picture, null);
          paint(picture, state.doodle.drawings?.[id] || []);
          $("drawingCaption").textContent = gartic ? `${playerName(id)}’s drawing`
            : `Drawing ${index + 1} of ${ids.length}${id === state.doodle.ownDrawing ? " · Yours" : ""}`;
          $("previousDrawing").disabled = index === 0;
          $("nextDrawing").disabled = index === ids.length - 1;
        }
        $("previousDrawing").addEventListener("click", () => showDrawingAt(index - 1));
        $("nextDrawing").addEventListener("click", () => showDrawingAt(index + 1));
        showDrawingAt(0);
      }
      $("doodleNext")?.addEventListener("click", () => send("next"));
    }

    function render(nextState) {
      const ids = nextState.doodle.gallery || [];
      const nextView = `${nextState.sequence}:${nextState.phase}:${ids.join(",")}:${nextState.doodle.participants.includes(nextState.me)}`;
      if (view !== nextView) {
        const phaseChanged = !state || state.phase !== nextState.phase || state.sequence !== nextState.sequence;
        const remainingOrder = view?.startsWith(`${nextState.sequence}:ranking:`) ? order.filter(id => ids.includes(id)) : [];
        reset();
        view = nextView;
        state = nextState;
        order = remainingOrder;
        panel.classList.toggle("doodle-preview", ["countdown", "preview"].includes(state.phase));
        if (["countdown", "preview"].includes(state.phase)) showPreview();
        if (state.phase === "picking") showChoices();
        if (["drawing", "final-guess"].includes(state.phase)) showDrawing();
        if (state.phase === "ranking") showRanking(ids);
        if (state.phase === "reveal") showReveal();
        if (phaseChanged) resetCompactGameScroll();
      } else state = nextState;

      let skip = panel.querySelector(".doodle-skip");
      if (state.doodle.canSkip && !skip) {
        skip = document.createElement("button");
        skip.type = "button";
        skip.className = "ghost doodle-skip";
        skip.textContent = "Skip round";
        skip.addEventListener("click", () => send("skip"));
        panel.append(skip);
      }
      if (skip) skip.classList.toggle("hide", !state.doodle.canSkip);

      const ready = state.doodle.ready.includes(state.me);
      const waiting = waitingText(state.players, state.doodle.waitingFor.filter(id => id !== state.me));
      if (["drawing", "final-guess"].includes(state.phase)) {
        const { draw, gartic } = permissions();
        if (gartic && !draw && canvas) {
          liveStrokes = [...(state.doodle.drawings?.[state.doodle.drawer] || [])];
          paint(canvas, null);
          paint(canvas, liveStrokes);
        }
        if (ready) {
          canvas?.removeAttribute("data-editable");
          for (const input of panel.querySelectorAll(".doodle-toolbar button, .doodle-toolbar input")) input.disabled = true;
          $("doodleReady").textContent = "Ready";
        }
        updateGuessCount();
        $("turnStatus").textContent = state.phase === "final-guess" ? (permissions().guess ? "Final chance to guess" : waiting || "Final guesses are locked")
          : gartic ? draw ? "Your turn to draw" : "Guess while the drawing updates" : ready ? waiting || "Drawing submitted" : `${state.doodle.ready.length} ready`;
      } else if (state.phase === "ranking") {
        updateRanking();
        $("turnStatus").textContent = state.doodle.voted.includes(state.me) || !state.doodle.waitingFor.includes(state.me)
          ? waiting || "Voting complete" : `${state.doodle.voted.length} rankings submitted`;
      } else {
        $("turnStatus").textContent = { reveal: "Round complete", picking: "Choosing a Pokémon", countdown: "Preview starts in", preview: "Drawing starts in" }[state.phase];
      }
      if (state.doodle.skipped && state.phase !== "reveal") $("turnStatus").textContent = "Round skipped";
    }

    function drawLive(message) {
      if (state?.phase !== "drawing" || !canvas || state.sequence !== message.sequence || permissions().draw) return;
      if (message.undoTo !== undefined) {
        liveStrokes = liveStrokes.slice(0, message.undoTo);
        paint(canvas, null);
        paint(canvas, liveStrokes);
      } else if (message.strokes === null) {
        liveStrokes = [];
        paint(canvas, null);
      } else {
        liveStrokes.push(...message.strokes);
        paint(canvas, message.strokes);
      }
    }

    return { render, reset, drawLive };
  }

  window.PokedexDoodle = { create, paint };
})();
