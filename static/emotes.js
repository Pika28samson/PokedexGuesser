(() => {
  "use strict";

  const builtins = [
    ["thumbs", "Thumbs up", "thumbs_up_01"],
    ["cry", "Crying", "cry"],
    ["laugh", "Laughing", "laugh"],
    ["angry", "Angry", "angry"]
  ].map(([id, name, file]) => ({ id, name, src: `./static/emote_king_${file}.webp` }));
  const defaults = builtins.map(emote => emote.id);
  const storageKey = "pokedex-guesser-emotes-v1";
  const maxImageLength = 300_000;
  const legacyFrame = { left: 42, top: 62, width: 172, height: 138 };
  const editor = $("emoteCanvas");
  const viewport = $("emoteCanvasViewport");
  const context = editor.getContext("2d");
  const cropPreview = $("emoteUploadCrop");
  const cropFields = [...$("emoteCropFields").querySelectorAll("input")];
  let collection = [];
  let slots = [...defaults];
  let selectedSlot = 0;
  let project;
  let framePromise;
  let frame;
  let gesture;
  let zoom = 1;
  let pan = false;
  let importArt;
  let shareSession;
  let upload;
  let uploadAttempt = 0;
  let importAttempt = 0;
  let importConnection;
  let erasing = false;
  let sliderEdit;

  function safePicture(src) {
    if (typeof src !== "string" || src.length > maxImageLength ||
        !/^data:image\/(?:webp;base64,UklGR[A-Za-z0-9+/]+|png;base64,iVBORw0KGgo[A-Za-z0-9+/]+)={0,2}$/.test(src)) return false;
    const start = src.indexOf(",") + 1;
    if (src.length - start < 40 || (src.length - start) % 4 !== 0) return false;
    const header = atob(src.slice(start, start + 40));
    const bytes = new DataView(Uint8Array.from(header, char => char.charCodeAt(0)).buffer);
    let width, height;
    if (src.startsWith("data:image/png") && header.slice(12, 16) === "IHDR") {
      width = bytes.getUint32(16);
      height = bytes.getUint32(20);
    } else if (header.slice(8, 12) === "WEBP") {
      const codec = header.slice(12, 16);
      if (codec === "VP8X" && !(bytes.getUint8(20) & 2)) {
        width = 1 + (bytes.getUint32(23, true) >>> 8);
        height = 1 + (bytes.getUint32(26, true) >>> 8);
      } else if (codec === "VP8L" && bytes.getUint8(20) === 47) {
        const size = bytes.getUint32(21, true);
        width = 1 + (size & 0x3fff);
        height = 1 + (size >>> 14 & 0x3fff);
      } else if (codec === "VP8 " && header.slice(23, 26) === "\x9d\x01\x2a") {
        width = bytes.getUint16(26, true) & 0x3fff;
        height = bytes.getUint16(28, true) & 0x3fff;
      }
    }
    return width > 0 && height > 0 && width <= 512 && height <= 512;
  }

  function resolve(value) {
    return builtins.find(emote => emote.id === value) ??
      (safePicture(value) ? { name: "Custom emote", src: value } : undefined);
  }

  function equipped() {
    return slots.map(id => [...builtins, ...collection].find(emote => emote.id === id));
  }

  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (Array.isArray(saved?.collection)) collection = saved.collection.filter(emote =>
      typeof emote?.id === "string" && typeof emote.name === "string" && safePicture(emote.src));
    if (saved?.slots?.length === 4 && new Set(saved.slots).size === 4 &&
        saved.slots.every(id => defaults.includes(id) || collection.some(emote => emote.id === id))) slots = saved.slots;
  } catch { /* The built-in set is usable without storage. */ }

  function persist(nextCollection, nextSlots, status) {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ collection: nextCollection, slots: nextSlots }));
    } catch {
      status.textContent = "Could not save on this device. Free some browser storage and try again.";
      return false;
    }
    collection = nextCollection;
    slots = nextSlots;
    return true;
  }

  function emoteName(name, fallback = "Shared emote") {
    return typeof name === "string" ? name.trim().slice(0, 32) || fallback : fallback;
  }

  function saveImportedEmote(src, name, status) {
    const emote = { id: crypto.randomUUID(), name, src, background: false };
    return persist([...collection, emote], slots, status);
  }

  function button(label, action) {
    const item = document.createElement("button");
    item.type = "button";
    item.textContent = label;
    item.addEventListener("click", action);
    return item;
  }

  function thumb(emote) {
    const image = document.createElement("img");
    image.src = emote.src;
    image.alt = emote.name;
    return image;
  }

  function equip(id, status = $("emoteStatus")) {
    const next = [...slots];
    const previous = next.indexOf(id);
    if (previous >= 0) next[previous] = next[selectedSlot];
    next[selectedSlot] = id;
    if (!persist(collection, next, status)) return false;
    render();
    return true;
  }

  function previewEmote(emote) {
    const dialog = $("emotePreviewDialog");
    const status = $("emotePreviewStatus");
    $("emotePreviewName").textContent = emote.name;
    $("emotePreviewImage").src = emote.src;
    status.textContent = "";
    const controls = [
      button("Equip", () => {
        if (!equip(emote.id, status)) return;
        dialog.close();
        [...$("emoteCollection").querySelectorAll(".emote-preview-button")]
          .find(control => control.dataset.emoteId === emote.id)?.focus();
      }),
      button("Share", () => {
        dialog.close();
        share(emote);
      }),
      button("Edit", () => {
        dialog.close();
        openEditor(collection.includes(emote) ? emote : { name: `${emote.name} edit`, src: emote.src });
      })
    ];
    if (collection.includes(emote)) {
      const deleteButton = button("Delete emote", () => removeEmote(emote));
      deleteButton.classList.add("danger");
      controls.push(deleteButton);
    }
    $("emotePreviewActions").replaceChildren(...controls);
    dialog.showModal();
  }

  function removeEmote(emote) {
    if (!confirm(`Delete “${emote.name}”?`)) return;
    const nextSlots = slots.map(id => id === emote.id ? defaults.find(item => !slots.includes(item)) : id);
    if (!persist(collection.filter(item => item !== emote), nextSlots, $("emotePreviewStatus"))) return;
    $("emotePreviewDialog").close();
    render();
    $("emoteStatus").textContent = "Emote deleted.";
  }

  function render() {
    $("emoteSlots").replaceChildren(...equipped().map((emote, index) => {
      const slot = button(`Slot ${index + 1}`, () => {
        selectedSlot = index;
        for (const [position, element] of [...$("emoteSlots").children].entries()) {
          element.setAttribute("aria-pressed", position === index);
        }
      });
      slot.prepend(thumb(emote));
      slot.setAttribute("aria-pressed", index === selectedSlot);
      return slot;
    }));
    $("emoteCollection").replaceChildren(...[...builtins, ...collection].map(emote => {
      const card = document.createElement("article");
      card.className = "card emote-card";
      const preview = button(emote.name, () => previewEmote(emote));
      preview.className = "ghost emote-preview-button";
      preview.dataset.emoteId = emote.id;
      preview.setAttribute("aria-haspopup", "dialog");
      const image = thumb(emote);
      image.alt = "";
      preview.prepend(image);
      card.append(preview, button("Equip", () => equip(emote.id)));
      return card;
    }));
  }

  function canvas(width, height) {
    return Object.assign(document.createElement("canvas"), { width, height });
  }

  function loadPicture(src) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("The image could not be loaded."));
      image.src = src;
    });
  }

  async function prepareFrame() {
    // Keep the supplied frame usable from local files and when its asset URL is unavailable.
    const image = await loadPicture("data:image/webp;base64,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");
    const base = canvas(image.width, image.height);
    base.getContext("2d").drawImage(image, 0, 0);
    frame = { base };
    return frame;
  }

  function getFrame() {
    framePromise ??= prepareFrame().catch(error => {
      framePromise = undefined;
      throw error;
    });
    return framePromise;
  }

  function newDrawing() {
    return { type: "drawing", opacity: 1, image: canvas(editor.width, editor.height) };
  }

  function imageLayer(image) {
    const { width, height } = frame.base;
    return { type: "image", opacity: 1, image, x: width / 2, y: height / 2, scale: 100, rotation: 0 };
  }

  function fitImage(image, bounds) {
    return Math.min(bounds.width / image.width, bounds.height / image.height);
  }

  function expandLegacyImage(layer) {
    return { ...layer, x: layer.x + legacyFrame.left, y: layer.y + legacyFrame.top,
      scale: layer.scale * fitImage(layer.image, legacyFrame) / fitImage(layer.image, frame.base) };
  }

  function sharedImageLayer(image) {
    const layer = imageLayer(image);
    const aspect = image.width / image.height;
    const legacyDifference = Math.abs(aspect - legacyFrame.width / legacyFrame.height);
    const fullDifference = Math.abs(aspect - frame.base.width / frame.base.height);
    if (legacyDifference >= fullDifference) return layer;
    return expandLegacyImage({ ...layer, x: legacyFrame.width / 2, y: legacyFrame.height / 2 });
  }

  function renderArt(ink, layers) {
    const { base } = frame;
    ink.clearRect(0, 0, base.width, base.height);
    if (project.background) ink.drawImage(base, 0, 0);
    for (const layer of layers) {
      ink.save();
      ink.globalAlpha = layer.opacity;
      if (layer.type === "image") {
        const fit = fitImage(layer.image, base) * layer.scale / 100;
        const width = layer.image.width * fit, height = layer.image.height * fit;
        ink.translate(layer.x, layer.y);
        ink.rotate(layer.rotation * Math.PI / 180);
        ink.drawImage(layer.image, -width / 2, -height / 2, width, height);
      } else {
        ink.drawImage(layer.image, 0, 0);
      }
      ink.restore();
    }
  }

  function refreshEditor() {
    const { layers, selected, background } = project;
    const layer = layers[selected];
    const isImage = layer?.type === "image";
    $("emotePenTools").classList.toggle("hide", !layer || isImage);
    $("emoteImageTools").classList.toggle("hide", !isImage);
    $("emoteOpacity").disabled = !layer;
    $("emoteOpacity").value = Math.round((layer?.opacity ?? 1) * 100);
    $("emoteOpacityValue").textContent = `${$("emoteOpacity").value}%`;
    $("raiseEmoteLayer").disabled = !layer || selected === layers.length - 1;
    $("lowerEmoteLayer").disabled = !layer || selected === 0;
    $("deleteEmoteLayer").disabled = !layer && (selected !== -1 || !background);
    $("undoEmote").disabled = !project.history.length;
    if (isImage) {
      $("emoteImageScale").value = layer.scale;
      $("emoteImageRotation").value = layer.rotation;
    }
    const buttons = layers.map((item, index) => {
      const control = button(item.name, () => {
        project.selected = index;
        sliderEdit = undefined;
        refreshEditor();
        $("emoteLayers").children[layers.length - 1 - index].focus();
      });
      control.setAttribute("aria-pressed", selected === index);
      return control;
    }).reverse();
    if (background) {
      const base = button("Background", () => { project.selected = -1; refreshEditor(); });
      base.setAttribute("aria-pressed", selected === -1);
      buttons.push(base);
    }
    $("emoteLayers").replaceChildren(...buttons);
    renderArt(context, layers);
  }

  function addLayer(layer) {
    layer.name = `${layer.type === "image" ? "Image" : "Drawing"} ${project.nextLayer++}`;
    project.layers.push(layer);
    project.selected = project.layers.length - 1;
    project.dirty = true;
    refreshEditor();
  }

  function rememberEdit(drawing) {
    const { layers, selected, background, dirty, nextLayer, history } = project;
    const previous = layers.map(layer => ({ ...layer }));
    if (drawing) {
      const copy = canvas(drawing.image.width, drawing.image.height);
      copy.getContext("2d").drawImage(drawing.image, 0, 0);
      drawing.image = copy;
    }
    history.push({ layers: previous, selected, background, dirty, nextLayer });
    if (history.length > 32) history.shift();
    $("undoEmote").disabled = false;
  }

  async function openEditor(emote) {
    $("emoteStatus").textContent = "";
    try {
      await getFrame();
      editor.width = frame.base.width;
      editor.height = frame.base.height;
      const legacy = emote?.canvasWidth !== editor.width;
      const layers = emote?.layers ? await Promise.all(emote.layers.map(async ({ src, ...layer }) => {
        const image = await loadPicture(src);
        if (layer.type === "image") {
          const restored = { ...layer, image };
          return legacy ? expandLegacyImage(restored) : restored;
        }
        const drawing = newDrawing().image;
        drawing.getContext("2d").drawImage(image, legacy ? legacyFrame.left : 0, legacy ? legacyFrame.top : 0);
        return { ...layer, image: drawing };
      })) : emote ? [{ ...sharedImageLayer(await loadPicture(emote.src)), name: "Imported image" }] : [];
      project = { id: emote?.id, layers, selected: layers.length - 1, nextLayer: emote?.nextLayer ?? layers.length + 1,
        background: emote?.background ?? (!emote || Boolean(emote.layers)), dirty: false, history: [] };
      sliderEdit = undefined;
      $("emoteName").value = emote?.name ?? "";
      $("emoteEditorStatus").textContent = "";
      if (!layers.length) {
        addLayer(newDrawing());
        project.dirty = false;
      } else refreshEditor();
      screen("emoteEditorScreen");
      setEraser(false);
      setPan(false);
      setZoom(1);
      viewport.scrollLeft = viewport.scrollTop = 0;
    } catch (error) {
      console.error("Could not open the emote editor.", error);
      $("emoteStatus").textContent = "Could not open the emote maker. Try again.";
    }
  }

  function moveLayer(offset) {
    const { layers, selected } = project;
    const next = selected + offset;
    if (!layers[selected] || !layers[next]) return;
    rememberEdit();
    [layers[selected], layers[next]] = [layers[next], layers[selected]];
    project.selected = next;
    project.dirty = true;
    refreshEditor();
  }

  function pointerPosition(event) {
    const box = editor.getBoundingClientRect();
    return { x: (event.clientX - box.left) * editor.width / box.width, y: (event.clientY - box.top) * editor.height / box.height };
  }

  function setZoom(value) {
    const view = viewport.getBoundingClientRect();
    const before = editor.getBoundingClientRect();
    const centerX = view.left + viewport.clientWidth / 2;
    const centerY = view.top + viewport.clientHeight / 2;
    const x = (centerX - before.left) / before.width;
    const y = (centerY - before.top) / before.height;
    zoom = Math.max(.5, Math.min(4, value));
    editor.style.setProperty("--emote-zoom", zoom);
    $("emoteZoomOut").disabled = zoom === .5;
    $("emoteZoomIn").disabled = zoom === 4;
    $("emoteZoomReset").textContent = `${zoom * 100}%`;
    const after = editor.getBoundingClientRect();
    viewport.scrollLeft += after.left + after.width * x - centerX;
    viewport.scrollTop += after.top + after.height * y - centerY;
  }

  function setPan(enabled) {
    pan = enabled;
    editor.dataset.pan = pan;
    $("emotePan").setAttribute("aria-pressed", pan);
  }

  function setEraser(enabled) {
    erasing = enabled;
    $("emoteEraser").setAttribute("aria-pressed", erasing);
  }

  function paint(from, to, layer) {
    const ink = layer.image.getContext("2d");
    ink.save();
    ink.globalCompositeOperation = erasing ? "destination-out" : "source-over";
    ink.strokeStyle = ink.fillStyle = $("emotePenColour").value;
    ink.lineWidth = Number($("emotePenSize").value);
    ink.lineCap = "round";
    ink.beginPath();
    if (from.x === to.x && from.y === to.y) {
      ink.arc(to.x, to.y, ink.lineWidth / 2, 0, Math.PI * 2);
      ink.fill();
    } else {
      ink.moveTo(from.x, from.y);
      ink.lineTo(to.x, to.y);
      ink.stroke();
    }
    ink.restore();
  }

  editor.addEventListener("pointerdown", event => {
    if (gesture || event.button !== 0) return;
    if (pan) {
      gesture = { id: event.pointerId, panX: event.clientX, panY: event.clientY };
      editor.setPointerCapture(event.pointerId);
      return;
    }
    const layer = project?.layers[project.selected];
    if (!layer) return;
    rememberEdit(layer.type === "drawing" ? layer : undefined);
    const point = pointerPosition(event);
    gesture = { id: event.pointerId, point, layer };
    editor.setPointerCapture(event.pointerId);
    if (layer.type === "drawing") paint(point, point, layer);
    project.dirty = true;
    renderArt(context, project.layers);
  });

  editor.addEventListener("pointermove", event => {
    if (gesture?.id !== event.pointerId) return;
    if (gesture.panX !== undefined) {
      viewport.scrollLeft += gesture.panX - event.clientX;
      viewport.scrollTop += gesture.panY - event.clientY;
      gesture.panX = event.clientX;
      gesture.panY = event.clientY;
      return;
    }
    const to = pointerPosition(event);
    const { point, layer } = gesture;
    if (layer.type === "drawing") paint(point, to, layer);
    else {
      layer.x += to.x - point.x;
      layer.y += to.y - point.y;
    }
    gesture.point = to;
    renderArt(context, project.layers);
  });
  for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) {
    editor.addEventListener(event, ({ pointerId }) => { if (gesture?.id === pointerId) gesture = undefined; });
  }

  function updateLayer(key, value) {
    const layer = project?.layers[project.selected];
    if (!layer) return;
    if (sliderEdit !== key) {
      rememberEdit();
      sliderEdit = key;
    }
    layer[key] = value;
    project.dirty = true;
    renderArt(context, project.layers);
  }

  function encodeImage(source, limit = 48_000, preserveSize = false) {
    const output = canvas(source.width, source.height);
    let scale = 1;
    while (output.width > 0 && output.height > 0) {
      output.getContext("2d").drawImage(source, 0, 0, output.width, output.height);
      for (const quality of [.9, .72, .52]) {
        const src = output.toDataURL("image/webp", quality);
        if (src.length <= limit && safePicture(src)) return src;
      }
      if (preserveSize || (output.width === 1 && output.height === 1)) break;
      scale *= .8;
      output.width = Math.max(1, Math.round(source.width * scale));
      output.height = Math.max(1, Math.round(source.height * scale));
    }
    throw new Error("The image could not be saved.");
  }

  const transferLabel = "pokedex-emote-v1";
  const transferId = token => `${transferLabel}-${token}`;

  function closeShare() {
    const previous = shareSession;
    shareSession = undefined;
    clearTimeout(previous?.expiry);
    previous?.peer?.destroy();
  }

  function readImageDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  async function shareSource(emote) {
    if (safePicture(emote.src)) return emote.src;
    try {
      const response = await fetch(emote.src);
      if (!response.ok) throw new Error();
      const src = await readImageDataUrl(await response.blob());
      if (safePicture(src)) return src;
    } catch { /* The browser can still package built-in images opened from local files. */ }
    return encodeImage(await loadPicture(emote.src), maxImageLength, true);
  }

  function receiveLiveEmote(token, signal) {
    const service = window.PokedexPeer;
    return new Promise((resolve, reject) => {
      let peer, done = false;
      const timeout = setTimeout(() => finish(new Error("The live share timed out.")), 45_000);
      const cancel = () => finish(new Error("The emote connection was cancelled."));
      function finish(error, emote) {
        if (done) return;
        done = true;
        clearTimeout(timeout);
        signal.removeEventListener("abort", cancel);
        peer?.destroy();
        if (error) reject(error);
        else resolve(emote);
      }
      signal.addEventListener("abort", cancel, { once: true });
      service.open().then(connectionPeer => {
        if (done) return connectionPeer.destroy();
        peer = connectionPeer;
        peer.on("error", error => finish(new Error(error.type === "peer-unavailable"
          ? "The sender’s device is unavailable. Ask them to return to the Emotes page, then retry."
          : "The connection service could not reach the sender. Try again.")));
        const connection = peer.connect(transferId(token), { label: transferLabel, reliable: true });
        if (!connection) return finish(new Error("Could not start a connection to the sender. Try again."));
        const pipe = service.transport(connection, {
          open() {
            try { pipe.send({ type: "request-emote" }); }
            catch (error) { finish(error); }
          },
          message(message) {
            if (message.type !== "emote" || !safePicture(message.src)) return finish(new Error("Invalid shared emote."));
            finish(undefined, message);
          },
          close(reason) { finish(new Error(reason || "The connection closed before the image arrived. Try again.")); }
        });
      }).catch(finish);
    });
  }

  async function share(emote) {
    closeShare();
    const status = $("emoteShareStatus");
    const session = {};
    shareSession = session;
    status.textContent = "Starting live share…";
    $("emoteShareQr").classList.add("hide");
    $("emoteShareLink").value = "";
    $("copyEmoteLink").disabled = true;
    const name = emoteName(emote.name);
    $("downloadEmote").href = emote.src;
    $("downloadEmote").download = name + (emote.src.endsWith(".webp") || emote.src.startsWith("data:image/webp") ? ".webp" : ".png");
    $("emoteShareDialog").showModal();
    try {
      const src = await shareSource(emote);
      if (shareSession !== session) return;
      const token = crypto.randomUUID().replaceAll("-", "");
      const service = window.PokedexPeer;
      const peer = await service.open(transferId(token));
      if (shareSession !== session) return peer.destroy();
      session.peer = peer;
      session.expiry = setTimeout(() => {
        if (shareSession !== session) return;
        closeShare();
        $("copyEmoteLink").disabled = true;
        $("emoteShareQr").classList.add("hide");
        status.textContent = "This live link expired. Reopen Share to create a new one.";
      }, 10 * 60_000);
      peer.on("disconnected", () => {
        if (shareSession === session && !peer.destroyed) peer.reconnect();
      });
      peer.on("connection", connection => {
        if (connection.label !== transferLabel || shareSession !== session) return connection.close();
        const pipe = service.transport(connection, {
          open() {},
          message(message) {
            if (message.type !== "request-emote") return;
            try { pipe.send({ type: "emote", name, src }); }
            catch { pipe.close(); }
          },
          close() {}
        });
      });
      peer.on("error", () => {
        if (shareSession !== session) return;
        status.textContent = "Live sharing disconnected. Reopen Share to get a new link.";
      });
      const url = new URL(location.pathname, location.href);
      url.hash = `share-emote=${token}`;
      session.link = url.href;
      $("emoteShareLink").value = url.href;
      $("copyEmoteLink").disabled = false;
      const qr = $("emoteShareQr");
      if (window.PokedexInviteQR.draw(qr, url.href)) qr.classList.remove("hide");
      status.textContent = "Keep this page open until the other device receives the emote. The live link lasts 10 minutes.";
    } catch {
      if (shareSession !== session) return;
      status.textContent = "Live sharing is unavailable. You can download the image to share it.";
    }
  }

  function saveEditor() {
    const status = $("emoteEditorStatus");
    try {
      const { id, layers, nextLayer } = project;
      const src = encodeImage(editor, maxImageLength, true);
      const savedLayers = layers.map(({ image, ...layer }) => ({
        ...layer, src: layer.type === "drawing" ? image.toDataURL("image/png") : encodeImage(image)
      }));
      const emote = { id: id ?? crypto.randomUUID(), name: $("emoteName").value.trim() || "My emote",
        src, layers: savedLayers, nextLayer, canvasWidth: editor.width, background: project.background };
      const next = id ? collection.map(item => item.id === id ? emote : item) : [...collection, emote];
      if (!persist(next, slots, status)) return;
      project = undefined;
      screen("emotesScreen");
    } catch {
      status.textContent = "Could not save this emote.";
    }
  }

  async function offerImport() {
    const live = location.hash.match(/^#share-emote=([0-9a-f]{32})$/);
    if (!live) return;
    const attempt = ++importAttempt;
    importConnection?.abort();
    importConnection = new AbortController();
    const status = $("emoteImportStatus");
    const input = $("emoteImportName");
    input.value = "";
    input.disabled = true;
    $("emoteImportPreview").classList.add("hide");
    $("importEmote").disabled = true;
    $("retryEmoteImport").classList.add("hide");
    importArt = undefined;
    status.textContent = "Connecting to the sender.";
    const dialog = $("emoteImportDialog");
    if (!dialog.open) dialog.showModal();
    try {
      const { src, name } = await receiveLiveEmote(live[1], importConnection.signal);
      await loadPicture(src);
      if (attempt !== importAttempt || !dialog.open) return;
      importArt = src;
      $("emoteImportPreview").src = src;
      $("emoteImportPreview").classList.remove("hide");
      input.value = emoteName(name);
      input.disabled = false;
      $("importEmote").disabled = false;
      status.textContent = "";
      history.replaceState(history.state, "", location.pathname + location.search);
    } catch (error) {
      if (attempt !== importAttempt || !dialog.open) return;
      status.textContent = error.message + " You can also ask the sender to send the image file.";
      $("retryEmoteImport").classList.remove("hide");
    }
  }

  function showCrop() {
    const { image, crop } = upload;
    const ink = cropPreview.getContext("2d");
    const { width, height } = cropPreview;
    const sx = width / image.width, sy = height / image.height;
    const x = crop.x * sx, y = crop.y * sy, w = crop.width * sx, h = crop.height * sy;
    ink.clearRect(0, 0, width, height);
    ink.drawImage(image, 0, 0, width, height);
    ink.fillStyle = "rgba(0, 0, 0, .55)";
    ink.beginPath();
    ink.rect(0, 0, width, height);
    ink.rect(x, y, w, h);
    ink.fill("evenodd");
    ink.strokeStyle = "#fff";
    ink.lineWidth = 2;
    ink.strokeRect(x, y, w, h);
    const limits = { x: image.width - 1, y: image.height - 1, width: image.width - crop.x, height: image.height - crop.y };
    for (const field of cropFields) {
      const key = field.dataset.crop;
      field.max = limits[key];
      field.value = crop[key];
    }
  }

  function resetCrop() {
    const { width, height } = upload.image;
    upload.crop = { x: 0, y: 0, width, height };
    showCrop();
  }

  function cropPoint(event) {
    const box = cropPreview.getBoundingClientRect();
    const { width, height } = upload.image;
    return {
      x: Math.round(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * width),
      y: Math.round(Math.max(0, Math.min(1, (event.clientY - box.top) / box.height)) * height)
    };
  }

  function dragCrop(event) {
    const start = upload?.drag;
    if (!start || start.id !== event.pointerId) return;
    const end = cropPoint(event);
    const width = Math.abs(end.x - start.x), height = Math.abs(end.y - start.y);
    if (!width || !height) return;
    upload.crop = { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width, height };
    showCrop();
  }

  function openUploadPicker() {
    $("emoteStatus").textContent = "";
    $("emoteUploadFile").click();
  }

  $("uploadEmote").addEventListener("click", openUploadPicker);
  $("emoteUploadFile").addEventListener("change", async event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    const attempt = ++uploadAttempt;
    const url = URL.createObjectURL(file);
    try {
      const [image, original] = await Promise.all([
        loadPicture(url),
        file.size <= maxImageLength * .75 && /^image\/(png|webp)$/.test(file.type) ? readImageDataUrl(file).catch(() => null) : null
      ]);
      if (attempt !== uploadAttempt || !$("emotesScreen").classList.contains("active")) return;
      const fit = 480 / Math.max(image.width, image.height);
      cropPreview.width = Math.max(1, Math.round(image.width * fit));
      cropPreview.height = Math.max(1, Math.round(image.height * fit));
      upload = { image, original: safePicture(original) ? original : undefined };
      resetCrop();
      $("emoteUploadName").value = emoteName(file.name.replace(/\.[^.]+$/, ""), "Uploaded emote");
      $("emoteUploadStatus").textContent = "";
      $("emoteUploadDialog").showModal();
    } catch {
      if (attempt === uploadAttempt) $("emoteStatus").textContent = "Could not open that image.";
    } finally {
      URL.revokeObjectURL(url);
    }
  });
  cropPreview.addEventListener("pointerdown", event => {
    if (!upload || upload.drag || event.button !== 0) return;
    upload.drag = { ...cropPoint(event), id: event.pointerId };
    cropPreview.setPointerCapture(event.pointerId);
  });
  cropPreview.addEventListener("pointermove", dragCrop);
  cropPreview.addEventListener("pointerup", event => {
    if (upload?.drag?.id !== event.pointerId) return;
    dragCrop(event);
    upload.drag = undefined;
  });
  for (const event of ["pointercancel", "lostpointercapture"]) {
    cropPreview.addEventListener(event, ({ pointerId }) => { if (upload?.drag?.id === pointerId) upload.drag = undefined; });
  }
  for (const field of cropFields) {
    field.addEventListener("change", () => {
      if (!upload) return;
      const { crop, image } = upload;
      if (Number.isFinite(field.valueAsNumber)) {
        crop[field.dataset.crop] = Math.max(Number(field.min), Math.min(Number(field.max), Math.round(field.valueAsNumber)));
        crop.width = Math.min(crop.width, image.width - crop.x);
        crop.height = Math.min(crop.height, image.height - crop.y);
      }
      showCrop();
    });
  }
  $("resetEmoteCrop").addEventListener("click", resetCrop);
  $("cancelEmoteUpload").addEventListener("click", () => $("emoteUploadDialog").close());
  $("emoteUploadDialog").addEventListener("close", () => { if (!$("emoteUploadDialog").open) upload = undefined; });
  $("emoteUploadForm").addEventListener("submit", event => {
    event.preventDefault();
    if (!upload) return;
    const status = $("emoteUploadStatus");
    try {
      const { image, crop, original } = upload;
      let src = original;
      if (!src || crop.width !== image.width || crop.height !== image.height) {
        const fit = Math.min(1, 512 / Math.max(crop.width, crop.height));
        const art = canvas(Math.max(1, Math.round(crop.width * fit)), Math.max(1, Math.round(crop.height * fit)));
        art.getContext("2d").drawImage(image, crop.x, crop.y, crop.width, crop.height, 0, 0, art.width, art.height);
        const png = art.toDataURL("image/png");
        src = safePicture(png) ? png : encodeImage(art, maxImageLength);
      }
      const name = emoteName($("emoteUploadName").value, "Uploaded emote");
      if (!saveImportedEmote(src, name, status)) return;
      $("emoteUploadDialog").close();
      render();
    } catch {
      status.textContent = "Could not save this emote.";
    }
  });

  $("makeEmote").addEventListener("click", () => openEditor());
  $("undoEmote").addEventListener("click", () => {
    if (gesture || !project.history.length) return;
    Object.assign(project, project.history.pop());
    sliderEdit = undefined;
    refreshEditor();
  });
  $("emoteEraser").addEventListener("click", () => setEraser(!erasing));
  $("emoteZoomOut").addEventListener("click", () => setZoom(zoom - .25));
  $("emoteZoomIn").addEventListener("click", () => setZoom(zoom + .25));
  $("emoteZoomReset").addEventListener("click", () => setZoom(1));
  $("emotePan").addEventListener("click", () => setPan(!pan));
  $("closeEmoteEditor").addEventListener("click", () => {
    if (project?.dirty && !confirm("Discard unsaved changes?")) return;
    project = undefined;
    screen("emotesScreen");
  });
  $("saveEmote").addEventListener("click", saveEditor);
  $("emoteName").addEventListener("input", () => { project.dirty = true; });
  $("addEmoteDrawing").addEventListener("click", () => {
    rememberEdit();
    addLayer(newDrawing());
  });
  $("addEmoteImage").addEventListener("click", () => $("emoteImageFile").click());
  $("emoteImageFile").addEventListener("change", async event => {
    const file = event.target.files[0];
    event.target.value = "";
    if (!file) return;
    const editing = project;
    const url = URL.createObjectURL(file);
    try {
      const image = await loadPicture(url);
      if (project !== editing) return;
      const fit = Math.min(1, 512 / Math.max(image.width, image.height));
      const layer = canvas(Math.max(1, Math.round(image.width * fit)), Math.max(1, Math.round(image.height * fit)));
      layer.getContext("2d").drawImage(image, 0, 0, layer.width, layer.height);
      rememberEdit();
      addLayer(imageLayer(layer));
      $("emoteEditorStatus").textContent = "";
    } catch {
      $("emoteEditorStatus").textContent = "Could not open that image.";
    } finally {
      URL.revokeObjectURL(url);
    }
  });
  $("raiseEmoteLayer").addEventListener("click", () => moveLayer(1));
  $("lowerEmoteLayer").addEventListener("click", () => moveLayer(-1));
  $("deleteEmoteLayer").addEventListener("click", () => {
    rememberEdit();
    if (project.selected === -1) {
      project.background = false;
      project.selected = project.layers.length - 1;
    } else project.layers.splice(project.selected, 1);
    project.selected = Math.min(project.selected, project.layers.length - 1);
    project.dirty = true;
    refreshEditor();
  });
  $("emoteOpacity").addEventListener("input", event => {
    updateLayer("opacity", Number(event.target.value) / 100);
    $("emoteOpacityValue").textContent = `${event.target.value}%`;
  });
  $("emoteImageScale").addEventListener("input", event => updateLayer("scale", Number(event.target.value)));
  $("emoteImageRotation").addEventListener("input", event => updateLayer("rotation", Number(event.target.value)));
  for (const id of ["emoteOpacity", "emoteImageScale", "emoteImageRotation"]) {
    $(id).addEventListener("change", () => { sliderEdit = undefined; });
  }
  async function copyShareLink(link) {
    $("emoteShareLink").value = link;
    try {
      await navigator.clipboard.writeText(link);
      $("emoteShareStatus").textContent = "Live link copied. Keep this page open until the other device receives the emote.";
    } catch {
      $("emoteShareLink").select();
    }
  }
  $("copyEmoteLink").addEventListener("click", () => { if (shareSession?.link) copyShareLink(shareSession.link); });
  window.addEventListener("pagehide", closeShare);
  $("retryEmoteImport").addEventListener("click", offerImport);
  $("emoteImportDialog").addEventListener("close", () => {
    if ($("emoteImportDialog").open) return;
    importConnection?.abort();
    if (/^#share-emote=/.test(location.hash)) history.replaceState(history.state, "", location.pathname + location.search);
  });
  $("importEmote").addEventListener("click", () => {
    const status = $("emoteImportStatus");
    if (!importArt || !$("emoteImportName").reportValidity()) return;
    try {
      if (!saveImportedEmote(importArt, emoteName($("emoteImportName").value), status)) return;
      $("emoteImportDialog").close();
      if (!window.OnlineGame?.active()) screen("emotesScreen");
    } catch {
      status.textContent = "Could not save this emote.";
    }
  });

  window.PokedexEmotes = { equipped, render, resolve };
  window.addEventListener("hashchange", offerImport);
  offerImport();
})();
