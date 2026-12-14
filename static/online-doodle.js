(() => {
  "use strict";

  const { garticMinimumPoints, inkColours, maxPhoneDescription } = window.PokedexRooms;
  const colourNames = ["Black", "White", "Red", "Orange", "Yellow", "Green", "Blue", "Purple", "Pink", "Brown"];
  const canvasMarkup = `<canvas class="doodle-canvas" width="640" height="400" aria-label="Pokémon drawing"></canvas>`;

  function fillRegion(context, width, height, x, y, colour) {
    const image = context.getImageData(0, 0, width, height);
    const pixels = new Uint32Array(image.data.buffer, image.data.byteOffset, width * height);
    const start = y * width + x;
    const previous = pixels[start];
    const rgb = Number.parseInt(colour.slice(1), 16);
    const replacement = new Uint32Array(Uint8Array.of(rgb >>> 16, rgb >>> 8, rgb, 255).buffer)[0];
    if (previous === replacement) return;
    const background = previous === 0 || previous === 0xffffffff;
    if (background && replacement === 0xffffffff) return;
    const queue = new Uint32Array(pixels.length);
    let tail = 0;
    function enqueue(pixel) {
      const current = pixels[pixel];
      if (current !== previous && !(background && (current === 0 || current === 0xffffffff))) return;
      pixels[pixel] = replacement;
      queue[tail++] = pixel;
    }
    enqueue(start);
    for (let head = 0; head < tail; head++) {
      const pixel = queue[head];
      const column = pixel % width;
      if (column > 0) enqueue(pixel - 1);
      if (column < width - 1) enqueue(pixel + 1);
      if (pixel >= width) enqueue(pixel - width);
      if (pixel < pixels.length - width) enqueue(pixel + width);
    }
    context.putImageData(image, 0, 0);
  }

  function paint(canvas, strokes) {
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (strokes === null) {
      context.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    for (const [colour, size, x, y, xx, yy] of strokes) {
      const fromX = x * canvas.width / 1000;
      const fromY = y * canvas.height / 1000;
      const ink = colour === null ? "#000000" : inkColours[colour] ?? colour;
      // A zero-width drawing command fills the region at its first point.
      if (size === 0) {
        fillRegion(context, canvas.width, canvas.height,
          Math.min(canvas.width - 1, Math.floor(fromX)), Math.min(canvas.height - 1, Math.floor(fromY)), ink);
        continue;
      }
      if (colour === null) context.globalCompositeOperation = "destination-out";
      context.beginPath();
      if (x === xx && y === yy) {
        context.fillStyle = ink;
        context.arc(fromX, fromY, size / 2, 0, Math.PI * 2);
        context.fill();
      } else {
        context.strokeStyle = ink;
        context.lineWidth = size;
        context.lineCap = "round";
        context.moveTo(fromX, fromY);
        context.lineTo(xx * canvas.width / 1000, yy * canvas.height / 1000);
        context.stroke();
      }
      if (colour === null) context.globalCompositeOperation = "source-over";
    }
  }

  function create({ action, sendInk, isHost, waitingText }) {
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
      const tools = [...panel.querySelectorAll("[data-doodle-tool]")];
      const activeColour = $("doodleActiveColour");
      const swatches = [...panel.querySelectorAll("[data-ink]")];
      const picker = bindColourPicker($("doodleColourPicker"), hex => {
        colour = hex;
        activeColour.style.background = hex;
        for (const swatch of swatches) swatch.setAttribute("aria-pressed", "false");
      });
      let tool = "pen";
      function selectTool(next) {
        tool = next;
        for (const control of tools) control.setAttribute("aria-pressed", String(control.dataset.doodleTool === next));
      }
      for (const control of tools) control.addEventListener("click", () => selectTool(control.dataset.doodleTool));
      const position = event => {
        const box = canvas.getBoundingClientRect();
        return [Math.round(1000 * clamp((event.clientX - box.left) / box.width, 0, 1)),
          Math.round(1000 * clamp((event.clientY - box.top) / box.height, 0, 1))];
      };
      const add = (ink, width, from, to) => {
        const stroke = [ink, width, ...from, ...to];
        strokes.push(stroke);
        paint(canvas, [stroke]);
        batch.push(stroke);
        if (batch.length >= 64) flush();
        else batchTimer ??= setTimeout(flush, 40);
      };
      function endStroke(event) {
        if (pointer?.id !== event.pointerId) return;
        pointer = undefined;
        flush();
        undo.disabled = !brushStarts.length || state.doodle.ready.includes(state.me);
      }
      canvas.addEventListener("pointerdown", event => {
        if (event.button !== 0 || !event.isPrimary || submitting || state.doodle.ready.includes(state.me)) return;
        if (pointer) endStroke({ pointerId: pointer.id });
        const at = position(event);
        if (tool === "eyedropper") {
          const x = Math.min(canvas.width - 1, Math.floor(at[0] * canvas.width / 1000));
          const y = Math.min(canvas.height - 1, Math.floor(at[1] * canvas.height / 1000));
          const [red, green, blue, alpha] = canvas.getContext("2d").getImageData(x, y, 1, 1).data;
          const hex = "#" + [red, green, blue].map(value =>
            Math.round(255 + (value - 255) * alpha / 255).toString(16).padStart(2, "0")).join("");
          const preset = inkColours.indexOf(hex);
          colour = preset < 0 ? hex : preset;
          picker.set(hex);
          activeColour.style.background = hex;
          for (const swatch of swatches) swatch.setAttribute("aria-pressed", String(Number(swatch.dataset.ink) === preset));
          selectTool("pen");
          return;
        }
        brushStarts.push(strokes.length);
        if (tool === "fill") {
          add(colour, 0, at, at);
          flush();
          undo.disabled = false;
          return;
        }
        pointer = { id: event.pointerId, at, ink: tool === "eraser" ? null : colour, width: size };
        undo.disabled = true;
        add(pointer.ink, pointer.width, at, at);
        try { canvas.setPointerCapture(event.pointerId); } catch { /* The next press also clears a stale pointer. */ }
      });
      canvas.addEventListener("pointermove", event => {
        if (pointer?.id !== event.pointerId || submitting || state.doodle.ready.includes(state.me)) return;
        if (event.pointerType === "mouse" && event.buttons === 0) return endStroke(event);
        const at = position(event);
        if (pointer.at[0] === at[0] && pointer.at[1] === at[1]) return;
        add(pointer.ink, pointer.width, pointer.at, at);
        pointer.at = at;
      });
      for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
        canvas.addEventListener(type, endStroke);
      }
      panel.querySelector(".doodle-palette").addEventListener("click", event => {
        const button = event.target.closest("[data-ink]");
        if (!button) return;
        colour = Number(button.dataset.ink);
        picker.set(inkColours[colour]);
        activeColour.style.background = inkColours[colour];
        for (const swatch of swatches) swatch.setAttribute("aria-pressed", String(swatch === button));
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
      bindDrawingConfirmation("doodleClear", () => {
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

    function drawingConfirmation(id, title, message, label, buttonClass) {
      return `<dialog class="stat-dialog" id="${id}Dialog" aria-labelledby="${id}Title">
        <form method="dialog">
          <h3 id="${id}Title">${title}</h3>
          <p>${message}</p>
          <div class="pillbar">
            <button value="cancel" class="ghost" autofocus>Keep drawing</button>
            <button value="confirm" class="${buttonClass}">${label}</button>
          </div>
        </form>
      </dialog>`;
    }

    function bindDrawingConfirmation(id, confirm) {
      const button = $(id);
      const dialog = $(`${id}Dialog`);
      button.addEventListener("click", () => {
        if (submitting || dialog.open) return;
        dialog.returnValue = "";
        dialog.showModal();
      });
      dialog.addEventListener("close", () => {
        if (dialog.returnValue !== "confirm" || !button.isConnected || submitting || state?.phase !== "drawing" ||
            state.doodle.ready.includes(state.me) || !permissions().draw) return;
        return confirm(button);
      });
    }

    async function send(name, details = {}) {
      if (submitting) return false;
      const current = view;
      submitting = true;
      try { return await action(name, { sequence: state.sequence, step: state.doodle.phone?.step, ...details }); }
      finally { if (view === current) submitting = false; }
    }

    function guessFeed() {
      return `<section class="doodle-guess-feed" aria-label="Guess chat">
        <h4>Guess chat</h4><ul role="log" aria-label="Round guesses" tabindex="0"></ul>
        <p>Guesses will appear here.</p></section>`;
    }

    function updateGuessFeed() {
      const feed = panel.querySelector(".doodle-guess-feed");
      if (!feed) return;
      const list = feed.querySelector("ul");
      const entries = state.doodle.guessLog ?? [];
      const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
      while (list.firstElementChild && Number(list.firstElementChild.dataset.number) < (entries[0]?.number ?? Infinity)) {
        list.firstElementChild.remove();
      }
      const latest = Number(list.lastElementChild?.dataset.number || 0);
      for (const { number, player, text, correct } of entries) {
        if (number <= latest) continue;
        const row = document.createElement("li");
        row.dataset.number = number;
        row.classList.toggle("correct", correct);
        const name = document.createElement("strong");
        name.textContent = playerName(player);
        const guess = document.createElement("span");
        guess.textContent = text ?? "Guessed correctly!";
        row.append(name, guess);
        list.append(row);
      }
      feed.querySelector("p").hidden = entries.length > 0;
      if (atBottom) list.scrollTop = list.scrollHeight;
    }

    function showDrawing() {
      const { gartic, draw, guess } = permissions();
      const phone = state.doodle.phone;
      const final = state.phase === "final-guess";
      const showReference = draw && state.doodle.showReference;
      const clearDialog = draw ? drawingConfirmation("doodleClear", "Clear your drawing?",
        "This will erase the entire canvas.", "Clear drawing", "danger") : "";
      const readyDialog = draw && !gartic ? drawingConfirmation("doodleReady", "Submit your drawing?",
        phone ? "The next player will get this drawing." : "Your drawing will be locked for this round.",
        "Confirm ready", "primary") : "";
      const guessForm = guess ? pokemonGuessForm(final ? "Submit final guess" : "Guess") : "";
      const announcement = final && state.doodle.firstGuesser
        ? `<p class="doodle-announcement" role="alert">${escapeHtml(playerName(state.doodle.firstGuesser))} guessed the Pokémon!</p>`
        : "";
      panel.innerHTML = `<h3>${phone ? "Draw the prompt" : final ? "Final guess" : gartic ? draw ? `Draw ${escapeHtml(state.doodle.prompt)}` : `${escapeHtml(playerName(state.doodle.drawer))} is drawing`
        : `Draw ${escapeHtml(state.doodle.prompt)}${showReference ? "" : " from memory"}`}</h3>
        ${phone && draw ? `<p class="phone-prompt">${escapeHtml(state.doodle.prompt || "The previous player left this prompt blank. Draw whatever comes to mind.")}</p>` : ""}
        ${announcement}${final && guess ? `<p>You have one final guess before the timer runs out.</p>${guessForm}` : ""}
        ${gartic && state.doodle.drawer !== state.me && state.doodle.participants.includes(state.me) ? '<p class="doodle-guess-count" role="status"></p>' : ""}
        ${showReference ? referenceArtwork() : ""}
        ${!gartic && !draw ? "<p>Drawings will be revealed when the drawing phase ends.</p>" : canvasMarkup}
        ${draw ? `<div class="doodle-toolbar doodle-palette" aria-label="Drawing colours">${inkColours.map((ink, i) =>
          `<button class="doodle-ink" type="button" data-ink="${i}" style="background:${ink}" aria-label="${colourNames[i]}" aria-pressed="${i === colour}"></button>`).join("")}</div>
          <div class="doodle-toolbar"><label for="doodleSize">Brush size <input id="doodleSize" type="range" min="1" max="40" value="${size}"></label>
          <div class="doodle-tools" role="group" aria-label="Drawing tools">
            <button data-doodle-tool="pen" type="button" aria-pressed="true">Pen</button>
            <button data-doodle-tool="fill" type="button" aria-pressed="false">Fill</button>
            <button data-doodle-tool="eraser" type="button" aria-pressed="false">Eraser</button>
            <button data-doodle-tool="eyedropper" type="button" aria-pressed="false">Eyedropper</button>
          </div>
          <button id="doodleUndo" type="button" disabled>Undo</button>
          <button id="doodleClear" type="button" aria-haspopup="dialog">Clear</button>${gartic ? "" : '<button class="primary" id="doodleReady" type="button" aria-haspopup="dialog">Ready</button>'}
          <details class="doodle-custom-colour"><summary>Custom colour <span id="doodleActiveColour" class="colour-swatch" style="background:${inkColours[colour] ?? colour}" aria-hidden="true"></span></summary>
            <div class="colour-picker" id="doodleColourPicker">
              <div class="colour-plane" role="slider" tabindex="0" aria-label="Brush colour saturation and brightness" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
                <span class="colour-cursor" aria-hidden="true"></span>
              </div>
              <input class="hue-slider" type="range" min="0" max="360" step="any" value="0" aria-label="Brush hue">
              <div class="colour-value"><label for="doodleHex">Hex</label>
                <input id="doodleHex" type="text" value="${inkColours[colour] ?? colour}" autocomplete="off" autocapitalize="characters" spellcheck="false">
                <span class="colour-swatch" aria-hidden="true"></span>
              </div>
            </div>
          </details></div>` : ""}
        ${final ? "" : guessForm}${gartic ? guessFeed() : ""}${clearDialog}${readyDialog}`;
      canvas = panel.querySelector("canvas");
      if (showReference) loadReference();
      if (draw) {
        strokes = [...(state.doodle.ownStrokes || [])];
        paint(canvas, strokes);
        bindCanvas();
      }
      if (draw && !gartic) {
        bindDrawingConfirmation("doodleReady", async ready => {
          ready.disabled = true;
          flush();
          if (!await send("ready-doodle")) ready.disabled = false;
        });
      }
      const form = panel.querySelector(".doodle-guess");
      if (form) bindGuess(form);
    }

    function pokemonGuessForm(label) {
      return `<form class="doodle-guess">
        <div class="autocomplete"><input maxlength="80" autocomplete="off" autocapitalize="none" aria-label="Search Pokémon" placeholder="Search by Pokémon name or Pokédex number" required>
        <div class="suggestions"></div></div><button class="primary">${label}</button>
      </form><p class="doodle-guess-feedback" role="status"></p>`;
    }

    function bindGuess(form) {
      const input = form.querySelector("input");
      const suggestions = form.querySelector(".suggestions");
      const roster = playPokemonRoster(state.larpLevel);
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
        const pokemon = number === null ? findPokemonByName(value, roster)
          : roster.find(entry => entry.speciesId === number && (entry.isDefault ?? entry.id === entry.speciesId));
        suggestions.classList.remove("active");
        const guess = pokemon?.display || value;
        if (state.doodle.phone) return send("guess-phone", { guess });
        const result = await send("guess-doodle", { guess, phase: state.phase });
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
      const waiting = state.doodle.phone ? "Players are choosing a Pokémon"
        : `${escapeHtml(playerName(state.doodle.drawer))} is choosing a Pokémon`;
      panel.innerHTML = options ? `<h3>${state.doodle.phone ? "Choose a Pokémon for the next player" : "Choose a Pokémon to draw"}</h3><div class="doodle-options">${options.map((name, i) =>
        `<button type="button" data-choice="${i}">${escapeHtml(name)}</button>`).join("")}</div>`
        : `<h3>${waiting}</h3>`;
      for (const button of panel.querySelectorAll("[data-choice]")) button.addEventListener("click", () => send("pick-doodle", { choice: Number(button.dataset.choice) }));
    }

    function showPhonePrompt() {
      const guessing = state.phase === "phone-guess";
      if (!state.doodle.participants.includes(state.me)) {
        panel.innerHTML = guessing ? "<h3>Players are making their final guesses</h3>" : "<h3>Players are describing their drawings</h3>";
        return;
      }
      const strokes = state.doodle.drawings?.[state.doodle.phone.drawing];
      const clue = strokes?.length ? canvasMarkup
        : state.doodle.phone.drawing ? "<p>The previous player left the drawing blank.</p>"
        : `<p class="phone-prompt">${escapeHtml(state.doodle.prompt ?? "The previous player left the description blank.")}</p>`;
      panel.innerHTML = `<h3>${guessing ? "Guess the Pokémon" : "Describe the drawing"}</h3>
        ${clue}
        ${guessing ? pokemonGuessForm("Submit final guess") : `<form class="phone-description">
          <label for="phoneDescription">Describe what you see in one sentence.</label>
          <textarea id="phoneDescription" rows="2" maxlength="${maxPhoneDescription}" required></textarea>
          <button type="submit" class="primary">Send description</button>
        </form>`}`;
      if (strokes?.length) paint(panel.querySelector("canvas"), strokes);
      const form = panel.querySelector("form");
      if (guessing) return bindGuess(form);
      form.addEventListener("submit", event => {
        event.preventDefault();
        const input = $("phoneDescription");
        const description = input.value.trim();
        if (!description) {
          input.focus();
          return;
        }
        send("describe-phone", { description });
      });
    }

    function showPhoneAlbum() {
      const { chains } = state.doodle.phone;
      const owners = Object.keys(chains).filter(id => chains[id].length);
      panel.innerHTML = `<h3>Gartic Phone chains</h3>
        ${owners.length ? `<div class="field"><label for="phoneChainSelect">Choose a chain</label>
          <select id="phoneChainSelect">${owners.map(id => `<option value="${id}"${id === state.me ? " selected" : ""}>${escapeHtml(playerName(id))}'s chain</option>`).join("")}</select>
        </div><ol class="phone-chain"></ol>` : "<p>No prompts were submitted.</p>"}
        ${isHost() ? state.phase === "finished" ? `<div class="doodle-toolbar">
          <button type="button" class="primary" id="phoneAgain">Play again</button>
          <button type="button" id="phoneModes">Another mode</button>
        </div>` : '<button type="button" class="primary" id="phoneNext">Next round</button>' : ""}`;
      const select = $("phoneChainSelect");
      function renderChain() {
        const list = panel.querySelector(".phone-chain");
        const chain = chains[select.value];
        list.innerHTML = chain.map(({ author, drawing, text, guess, correct }, index) => {
          const label = index === 0 ? "Pokémon picked by" : guess ? "Final guess by" : drawing ? "Drawn by" : "Described by";
          const missing = guess ? "No guess submitted." : drawing ? "No drawing submitted." : "No description submitted.";
          return `<li><strong>${label} ${escapeHtml(playerName(author))}</strong>
            ${drawing && state.doodle.drawings?.[drawing]?.length ? canvasMarkup : `<p>${escapeHtml(text ?? missing)}</p>`}
            ${correct === undefined ? "" : `<p>${correct ? "Correct" : "Incorrect"}</p>`}</li>`;
        }).join("");
        for (const [index, entry] of chain.entries()) {
          const picture = list.children[index].querySelector("canvas");
          if (picture) paint(picture, state.doodle.drawings[entry.drawing]);
        }
      }
      select?.addEventListener("change", renderChain);
      if (select) renderChain();
      $("phoneAgain")?.addEventListener("click", () => send("again"));
      $("phoneModes")?.addEventListener("click", () => send("modes"));
      $("phoneNext")?.addEventListener("click", () => send("next"));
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
        <p id="doodleVoteHint">Rank the other drawings from favourite to least favourite. Your ranking submits automatically.</p>${gallery(ids, true)}
        <div class="doodle-toolbar"><button id="clearRanks" type="button">Reset ranking</button></div>`;
      drawGallery(ids);
      const buttons = [...panel.querySelectorAll("[data-rank]")];
      if (buttons.length && order.length === buttons.length && !state.doodle.voted.includes(state.me)) order.pop();
      for (const button of buttons) button.addEventListener("click", async () => {
        order.push(button.dataset.rank);
        const currentView = view;
        const request = order.length === buttons.length && send("rank-doodle", { order: [...order] });
        updateRanking();
        if (request && !await request && view === currentView && state.phase === "ranking") {
          order.pop();
          updateRanking();
        }
      });
      $("clearRanks").addEventListener("click", () => { order = []; updateRanking(); });
    }

    function updateRanking() {
      const voted = state.doodle.voted.includes(state.me);
      const buttons = [...panel.querySelectorAll("[data-rank]")];
      for (const button of buttons) {
        const rank = order.indexOf(button.dataset.rank) + 1;
        button.textContent = rank ? `Rank ${rank}` : voted ? "Ranking locked" : `Give rank ${order.length + 1}`;
        button.disabled = voted || submitting || Boolean(rank);
      }
      $("clearRanks").disabled = voted || submitting || !order.length;
      $("doodleVoteHint").textContent = voted ? "Ranking submitted." : submitting ? "Submitting ranking…"
        : "Rank the other drawings from favourite to least favourite. Your ranking submits automatically.";
    }

    function showReveal() {
      const { gartic } = permissions();
      const ids = gartic ? [state.doodle.drawer] : state.doodle.gallery;
      const results = new Map(state.doodle.results.map(result => [result.id, result]));
      panel.innerHTML = `<h3>${escapeHtml(state.doodle.prompt)}</h3>${referenceArtwork()}
        ${ids.length ? `<div>${canvasMarkup}</div><div class="reveal-controls">
          <button type="button" id="previousDrawing" ${ids.length < 2 ? "hidden" : ""}>Previous</button>
          <output id="drawingCaption" aria-live="polite"></output>
          <button type="button" id="nextDrawing" ${ids.length < 2 ? "hidden" : ""}>Next drawing</button>
        </div>` : ""}
        ${gartic ? `<p>${state.doodle.results.length > 1 ? `${state.doodle.results.length - 1} correct ${state.doodle.results.length === 2 ? "guess" : "guesses"}` : "No correct guess."}</p>` : ""}
        <ul class="answer-list result-list">${state.doodle.results.map(result => `<li class="answer-row"><div class="result-line">
          <strong>${escapeHtml(playerName(result.id))}</strong>${result.points ? `<span class="result-points">+${result.points} pts</span>` : ""}
          ${result.lostLife ? '<span class="result-life">−1 life</span>' : ""}${result.skipped ? '<span>Skipped</span>' : ""}</div></li>`).join("")}</ul>
        ${isHost() ? `<button class="primary" id="doodleNext" type="button">${state.last ? "View results" : "Next round"}</button>` : ""}
        ${gartic ? guessFeed() : ""}`;
      loadReference();
      if (ids.length) {
        const picture = panel.querySelector("canvas");
        let index = 0;
        function showDrawingAt(position) {
          index = position;
          const id = ids[index];
          paint(picture, null);
          paint(picture, state.doodle.drawings?.[id] || []);
          const author = gartic ? id : state.doodle.drawingAuthors?.[id];
          const rank = results.get(author)?.rank;
          const tied = rank && state.doodle.results.some(result => result.id !== author && result.rank === rank);
          $("drawingCaption").textContent = gartic ? `${playerName(id)}'s drawing`
            : `${rank ? `${tied ? "Joint rank" : "Rank"} ${rank}` : "Unranked"} · ${playerName(author)}`;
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
      const phone = nextState.doodle.phone;
      const nextView = `${nextState.sequence}:${nextState.phase}:${ids.join(",")}:${nextState.doodle.participants.includes(nextState.me)}:${phone?.step ?? ""}`;
      if (view !== nextView) {
        const phaseChanged = !state || state.phase !== nextState.phase || state.sequence !== nextState.sequence;
        const remainingOrder = view?.startsWith(`${nextState.sequence}:ranking:`) ? order.filter(id => ids.includes(id)) : [];
        reset();
        view = nextView;
        state = nextState;
        order = remainingOrder;
        panel.classList.toggle("doodle-preview", ["countdown", "preview"].includes(state.phase));
        panel.classList.toggle("doodle-ranking", state.phase === "ranking");
        if (["countdown", "preview"].includes(state.phase)) showPreview();
        if (state.phase === "picking") showChoices();
        if (["drawing", "final-guess"].includes(state.phase)) showDrawing();
        if (state.phase === "describing" || state.phase === "phone-guess") showPhonePrompt();
        if (state.phase === "ranking") showRanking(ids);
        if (phone && ["reveal", "finished"].includes(state.phase)) showPhoneAlbum();
        if (!phone && state.phase === "reveal") showReveal();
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
      if (phone) {
        const reveal = ["reveal", "finished"].includes(state.phase);
        if (!reveal && ready) {
          canvas?.removeAttribute("data-editable");
          for (const input of panel.querySelectorAll("[data-choice], .phone-description :is(button, textarea), :is(.doodle-guess, .doodle-toolbar) :is(button, input)")) input.disabled = true;
          const customColour = panel.querySelector(".doodle-custom-colour");
          if (customColour) customColour.inert = true;
        }
        $("turnStatus").textContent = reveal ? "" : ready || !state.doodle.waitingFor.includes(state.me)
          ? waiting || (ready ? "Submitted" : "Waiting for the next round")
          : state.phase === "picking" ? "Choose a starting Pokémon" : `Turn ${phone.step} of ${phone.lastStep}`;
        return;
      }
      if (["drawing", "final-guess"].includes(state.phase)) {
        const { draw, gartic } = permissions();
        if (gartic && !draw && canvas) {
          const saved = state.doodle.drawings?.[state.doodle.drawer] ?? [];
          if (saved.length !== liveStrokes.length || saved.some((stroke, index) =>
            stroke.some((value, point) => value !== liveStrokes[index]?.[point]))) {
            liveStrokes = [...saved];
            paint(canvas, null);
            paint(canvas, liveStrokes);
          }
        }
        if (ready) {
          canvas?.removeAttribute("data-editable");
          for (const input of panel.querySelectorAll(".doodle-toolbar button, .doodle-toolbar input")) input.disabled = true;
          const customColour = panel.querySelector(".doodle-custom-colour");
          if (customColour) customColour.inert = true;
          $("doodleReady").textContent = "Ready";
        }
        updateGuessCount();
        $("turnStatus").textContent = state.phase === "final-guess" ? (permissions().guess ? "Final chance to guess" : waiting || "Final guesses are locked")
          : gartic ? draw ? "Draw the Pokémon" : "Guess while the drawing updates" : ready ? waiting || "Drawing submitted" : `${state.doodle.ready.length} ready`;
      } else if (state.phase === "ranking") {
        updateRanking();
        $("turnStatus").textContent = state.doodle.voted.includes(state.me) || !state.doodle.waitingFor.includes(state.me)
          ? waiting || "Voting complete" : `${state.doodle.voted.length} rankings submitted`;
      } else {
        $("turnStatus").textContent = { picking: "Choosing a Pokémon", countdown: "Preview starts in", preview: "Drawing starts in" }[state.phase] || "";
      }
      if (state.doodle.skipped && state.phase !== "reveal") $("turnStatus").textContent = "Round skipped";
      updateGuessFeed();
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
