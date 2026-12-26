(() => {
  "use strict";

  const maxMessage = 768 * 1024;
  const frameSize = 12 * 1024;
  const peerScript = "https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js";
  const roomId = code => "pokedex-guesser-v2-" + code;
  const stunServers = [
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun1.l.google.com:19302" },
    { urls: "stun:stun2.l.google.com:19302" },
    { urls: "stun:stun.cloudflare.com:3478" }
  ];
  const relayBrokers = [
    "wss://broker.hivemq.com:8884/mqtt",
    "wss://broker.emqx.io:8084/mqtt",
    "wss://mqtt.eclipseprojects.io:443/mqtt"
  ];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let loading;

  function randomHex(bytes = 6) {
    return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), b => b.toString(16).padStart(2, "0")).join("");
  }

  function load() {
    if (window.Peer) return Promise.resolve(window.Peer);
    if (!window.RTCPeerConnection) return Promise.reject(new Error("This browser does not support direct multiplayer."));
    if (!loading) {
      loading = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        function finish(error) {
          clearTimeout(timer);
          script.onload = script.onerror = null;
          if (error) {
            loading = undefined;
            script.remove();
            reject(error);
          } else {
            resolve(window.Peer);
          }
        }
        const failed = () => finish(new Error("Could not load the multiplayer connection service. Try again."));
        const timer = setTimeout(failed, 10_000);
        script.src = peerScript;
        script.onload = () => window.Peer ? finish() : failed();
        script.onerror = failed;
        document.head.append(script);
      });
    }
    return loading;
  }

  function configuredIceServers() {
    const custom = Array.isArray(window.POKEDEX_ICE_SERVERS) ? window.POKEDEX_ICE_SERVERS : [];
    return [...stunServers, ...custom];
  }

  async function open(id) {
    const Peer = await load();
    const options = {
      secure: true,
      config: {
        iceServers: configuredIceServers(),
        iceCandidatePoolSize: 4,
        sdpSemantics: "unified-plan"
      }
    };
    const peer = id ? new Peer(id, options) : new Peer(options);
    return new Promise((resolve, reject) => {
      function finish(error) {
        clearTimeout(timer);
        peer.off("open", ready);
        peer.off("error", failed);
        if (error) {
          peer.destroy();
          reject(error);
        } else {
          resolve(peer);
        }
      }
      function ready() { finish(); }
      function failed(error) { finish(error); }
      const timer = setTimeout(() => failed(new Error("Could not reach the multiplayer signalling service.")), 10_000);
      peer.on("open", ready);
      peer.on("error", failed);
    });
  }

  function transport(connection, { message, close, open }) {
    let parts = [];
    let length = 0;
    let stopped = false;
    let disconnectTimer;
    let sendTimer;
    let watchTimer;
    const outgoing = [];
    let observedPeer;
    let relayCandidate = false;
    let relayError = false;
    function negotiationMessage() {
      return !relayCandidate && (relayError || observedPeer?.iceGatheringState === "complete")
        ? "WebRTC could not connect. This device did not find a relay route."
        : "The networks could not establish a WebRTC connection.";
    }
    function stop(reason) {
      if (stopped) return;
      stopped = true;
      clearTimeout(disconnectTimer);
      clearTimeout(sendTimer);
      clearInterval(watchTimer);
      outgoing.length = 0;
      observedPeer?.removeEventListener("icecandidate", onCandidate);
      observedPeer?.removeEventListener("icecandidateerror", onCandidateError);
      observedPeer?.removeEventListener("connectionstatechange", checkState);
      observedPeer?.removeEventListener("iceconnectionstatechange", checkState);
      try { connection.close(); } catch {}
      close(reason);
    }
    function onCandidate({ candidate }) {
      if (candidate?.type === "relay" || /\btyp relay\b/.test(candidate?.candidate ?? "")) relayCandidate = true;
    }
    function onCandidateError({ url, errorCode }) {
      if (/^turns?:/i.test(url ?? "") && errorCode >= 300) relayError = true;
    }
    function checkState() {
      if (stopped || !observedPeer) return;
      clearTimeout(disconnectTimer);
      const states = [observedPeer.connectionState, observedPeer.iceConnectionState];
      if (states.includes("failed")) stop(negotiationMessage());
      else if (states.includes("closed")) stop();
      else if (states.includes("disconnected")) {
        disconnectTimer = setTimeout(() => stop("The WebRTC connection was interrupted."), 15_000);
      }
    }
    function watchConnection() {
      const peer = connection.peerConnection;
      if (!peer || observedPeer === peer) return Boolean(observedPeer);
      observedPeer = peer;
      clearInterval(watchTimer);
      peer.addEventListener("icecandidate", onCandidate);
      peer.addEventListener("icecandidateerror", onCandidateError);
      peer.addEventListener("connectionstatechange", checkState);
      peer.addEventListener("iceconnectionstatechange", checkState);
      queueMicrotask(checkState);
      return true;
    }
    function onOpen() {
      if (stopped) return;
      watchConnection();
      open();
    }
    if (!watchConnection()) {
      watchTimer = setInterval(() => {
        if (stopped || watchConnection()) clearInterval(watchTimer);
      }, 50);
    }
    if (connection.open) queueMicrotask(onOpen);
    else connection.once("open", onOpen);
    connection.on("close", () => stop());
    connection.on("error", () => {
      if (observedPeer?.iceConnectionState === "failed" || observedPeer?.connectionState === "failed") stop(negotiationMessage());
      else stop("The WebRTC data connection failed.");
    });
    connection.on("data", data => {
      if (stopped) return;
      if (typeof data !== "string" || !/^[.!]/.test(data) || data.length > frameSize + 1) return stop();
      parts.push(data.slice(1));
      length += data.length - 1;
      if (length > maxMessage || parts.length > Math.ceil(maxMessage / frameSize) + 1) return stop();
      if (data[0] !== "!") return;
      const json = parts.join("");
      parts = [];
      length = 0;
      let decoded;
      try { decoded = JSON.parse(json); } catch { return stop(); }
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return stop();
      message(decoded);
    });
    function sendNow(data) {
      const json = JSON.stringify(data).replace(/[^\u0000-\u007f]/g, character =>
        "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
      if (stopped || !connection.open) throw new Error("The peer connection is closed.");
      if (json.length > maxMessage || connection.dataChannel?.bufferedAmount > 2 * maxMessage || connection.bufferSize > 128) throw new Error("The connection could not send this update.");
      for (let offset = 0; offset < json.length; offset += frameSize) {
        const last = offset + frameSize >= json.length;
        connection.send((last ? "!" : ".") + json.slice(offset, offset + frameSize));
      }
    }

    function drain() {
      sendTimer = undefined;
      try {
        while (outgoing.length && !stopped) {
          if (connection.dataChannel?.bufferedAmount > maxMessage || connection.bufferSize > 48) break;
          const next = outgoing[0].next();
          if (next.done) outgoing.shift();
          else sendNow(next.value);
        }
        if (outgoing.length) sendTimer = setTimeout(drain, 20);
      } catch (error) { stop(error.message); }
    }

    return {
      send(data) {
        if (stopped || !connection.open) throw new Error("The peer connection is closed.");
        if (outgoing.length) outgoing.push([data][Symbol.iterator]());
        else sendNow(data);
      },
      sendBatch(messages) {
        if (stopped || !connection.open) throw new Error("The peer connection is closed.");
        outgoing.push(messages[Symbol.iterator]());
        if (sendTimer === undefined) drain();
      },
      close: stop
    };
  }

  // --- Encrypted WebSocket MQTT 3.1.1 Relay Fallback ---
  // Used automatically whenever direct WebRTC cannot punch through strict NAT / cellular CGNAT / firewalls.

  function fnvHash(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
    }
    return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  async function roomCrypto(code) {
    const subtle = globalThis.crypto?.subtle;
    if (subtle) {
      try {
        const topicBuf = await subtle.digest("SHA-256", encoder.encode(`pokedex-guesser-relay-v1:${code}`));
        const keyBuf = await subtle.digest("SHA-256", encoder.encode(`pokedex-guesser-e2e-v1:${code}`));
        const topicHash = Array.from(new Uint8Array(topicBuf).subarray(0, 16), b => b.toString(16).padStart(2, "0")).join("");
        const key = await subtle.importKey("raw", new Uint8Array(keyBuf).subarray(0, 16), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
        return {
          prefix: `pkdx/v1/${topicHash}`,
          async seal(text) {
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, encoder.encode(text)));
            const out = new Uint8Array(1 + 12 + ct.length);
            out[0] = 1;
            out.set(iv, 1);
            out.set(ct, 13);
            return out;
          },
          async unseal(bytes) {
            if (!bytes || bytes.length < 2) return null;
            if (bytes[0] === 1 && bytes.length >= 14) {
              try {
                const plain = await subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(1, 13) }, key, bytes.subarray(13));
                return decoder.decode(plain);
              } catch {
                return null;
              }
            }
            if (bytes[0] === 0) return decoder.decode(bytes.subarray(1));
            return null;
          }
        };
      } catch {}
    }
    const topicHash = fnvHash(`pokedex-guesser-relay-v1:${code}`) + fnvHash(`salt:${code}`);
    return {
      prefix: `pkdx/v1/${topicHash}`,
      async seal(text) {
        const plain = encoder.encode(text);
        const out = new Uint8Array(1 + plain.length);
        out[0] = 0;
        out.set(plain, 1);
        return out;
      },
      async unseal(bytes) {
        if (!bytes || bytes.length < 2 || bytes[0] !== 0) return null;
        return decoder.decode(bytes.subarray(1));
      }
    };
  }

  function encodeVarInt(n) {
    const out = [];
    do {
      let byte = n & 0x7f;
      n >>= 7;
      if (n > 0) byte |= 0x80;
      out.push(byte);
    } while (n > 0);
    return out;
  }

  function mqttConnectPacket(clientId) {
    const cid = encoder.encode(clientId);
    const vh = [0, 4, 77, 81, 84, 84, 4, 2, 0, 30]; // MQTT 3.1.1, clean session, 30s keepalive
    const remLen = vh.length + 2 + cid.length;
    const rem = encodeVarInt(remLen);
    const pkt = new Uint8Array(1 + rem.length + remLen);
    let o = 0;
    pkt[o++] = 0x10;
    pkt.set(rem, o); o += rem.length;
    pkt.set(vh, o); o += vh.length;
    pkt[o++] = (cid.length >> 8) & 0xff;
    pkt[o++] = cid.length & 0xff;
    pkt.set(cid, o);
    return pkt;
  }

  function mqttSubscribePacket(packetId, topic) {
    const tb = encoder.encode(topic);
    const remLen = 2 + 2 + tb.length + 1;
    const rem = encodeVarInt(remLen);
    const pkt = new Uint8Array(1 + rem.length + remLen);
    let o = 0;
    pkt[o++] = 0x82;
    pkt.set(rem, o); o += rem.length;
    pkt[o++] = (packetId >> 8) & 0xff;
    pkt[o++] = packetId & 0xff;
    pkt[o++] = (tb.length >> 8) & 0xff;
    pkt[o++] = tb.length & 0xff;
    pkt.set(tb, o); o += tb.length;
    pkt[o] = 0;
    return pkt;
  }

  function mqttPublishPacket(topic, payload) {
    const tb = encoder.encode(topic);
    const remLen = 2 + tb.length + payload.length;
    const rem = encodeVarInt(remLen);
    const pkt = new Uint8Array(1 + rem.length + remLen);
    let o = 0;
    pkt[o++] = 0x30;
    pkt.set(rem, o); o += rem.length;
    pkt[o++] = (tb.length >> 8) & 0xff;
    pkt[o++] = tb.length & 0xff;
    pkt.set(tb, o); o += tb.length;
    pkt.set(payload, o);
    return pkt;
  }

  function createMqttClient(url, { onReady, onPublish, onClose }) {
    let ws;
    let closed = false;
    let ready = false;
    let nextPacketId = 1;
    let pingTimer;
    let connectTimer;
    let recvBuf = new Uint8Array(0);
    const pending = [];

    function fail() {
      if (closed) return;
      closed = true;
      ready = false;
      clearInterval(pingTimer);
      clearTimeout(connectTimer);
      pending.length = 0;
      try { ws?.close(); } catch {}
      onClose?.();
    }

    function sendRaw(bytes) {
      if (closed || !ws || ws.readyState !== WebSocket.OPEN) return false;
      try {
        ws.send(bytes);
        return true;
      } catch {
        fail();
        return false;
      }
    }

    function processBuffer() {
      while (recvBuf.length >= 2 && !closed) {
        let mult = 1;
        let remLen = 0;
        let pos = 1;
        let complete = false;
        while (pos < recvBuf.length && pos <= 4) {
          const b = recvBuf[pos++];
          remLen += (b & 0x7f) * mult;
          if ((b & 0x80) === 0) {
            complete = true;
            break;
          }
          mult *= 128;
        }
        if (!complete) break;
        const total = pos + remLen;
        if (recvBuf.length < total) break;
        const pkt = recvBuf.subarray(0, total);
        recvBuf = recvBuf.subarray(total);
        const type = pkt[0] >> 4;
        if (type === 2) { // CONNACK
          if (pkt.length >= 4 && pkt[3] === 0) {
            clearTimeout(connectTimer);
            ready = true;
            pingTimer = setInterval(() => sendRaw(new Uint8Array([0xc0, 0x00])), 20_000);
            while (pending.length) sendRaw(pending.shift());
            onReady?.();
          } else {
            fail();
          }
        } else if (type === 3) { // PUBLISH
          const qos = (pkt[0] >> 1) & 3;
          if (pos + 2 > pkt.length) continue;
          const tLen = (pkt[pos] << 8) | pkt[pos + 1];
          const tEnd = pos + 2 + tLen;
          const pStart = tEnd + (qos > 0 ? 2 : 0);
          if (pStart > pkt.length) continue;
          const topic = decoder.decode(pkt.subarray(pos + 2, tEnd));
          const payload = pkt.slice(pStart);
          onPublish?.(topic, payload);
        }
      }
    }

    try {
      ws = new WebSocket(url, "mqtt");
      ws.binaryType = "arraybuffer";
    } catch {
      queueMicrotask(fail);
      return { subscribe() {}, publish() {}, close: fail, isReady: () => false };
    }

    connectTimer = setTimeout(fail, 6500);
    ws.onopen = () => {
      if (closed) return;
      sendRaw(mqttConnectPacket(`pkdx_${randomHex(6)}`));
    };
    ws.onmessage = event => {
      if (closed || !(event.data instanceof ArrayBuffer)) return;
      const chunk = new Uint8Array(event.data);
      if (!recvBuf.length) {
        recvBuf = chunk;
      } else {
        const merged = new Uint8Array(recvBuf.length + chunk.length);
        merged.set(recvBuf, 0);
        merged.set(chunk, recvBuf.length);
        recvBuf = merged;
      }
      processBuffer();
    };
    ws.onerror = () => fail();
    ws.onclose = () => fail();

    return {
      subscribe(topic) {
        if (closed) return;
        const id = nextPacketId = (nextPacketId % 65535) + 1;
        const pkt = mqttSubscribePacket(id, topic);
        if (ready) sendRaw(pkt);
        else pending.push(pkt);
      },
      publish(topic, payload) {
        if (closed) return false;
        const pkt = mqttPublishPacket(topic, payload);
        if (ready) return sendRaw(pkt);
        pending.push(pkt);
        return true;
      },
      isReady: () => ready && !closed,
      close() {
        if (closed) return;
        try {
          if (ws?.readyState === WebSocket.OPEN) ws.send(new Uint8Array([0xe0, 0x00])); // DISCONNECT
        } catch {}
        fail();
      }
    };
  }

  function createRelayPipe({ cryptoBox, sendTopic, client, handlers, alreadyOpen, onStop }) {
    let stopped = false;
    let opened = Boolean(alreadyOpen);
    let parts = [];
    let length = 0;
    let sendTimer;
    let pingTimer;
    let idleTimer;
    let sendChain = Promise.resolve();
    const outgoing = [];

    function resetIdle() {
      clearTimeout(idleTimer);
      if (stopped) return;
      idleTimer = setTimeout(() => stop("The relay connection timed out."), 30_000);
    }

    function sendEnvelope(text) {
      if (stopped) return;
      sendChain = sendChain.then(async () => {
        if (stopped) return;
        const sealed = await cryptoBox.seal(text);
        if (stopped) return;
        if (!client.publish(sendTopic, sealed)) stop("The relay connection dropped.");
      }).catch(() => stop("The relay connection could not encrypt the message."));
    }

    function stop(reason, notifyRemote = true) {
      if (stopped) return;
      stopped = true;
      clearTimeout(sendTimer);
      clearInterval(pingTimer);
      clearTimeout(idleTimer);
      outgoing.length = 0;
      if (notifyRemote && client.isReady()) {
        cryptoBox.seal("b").then(sealed => client.publish(sendTopic, sealed)).catch(() => {});
      }
      onStop?.();
      handlers.close(reason);
    }

    function sendNow(data) {
      if (stopped || !opened) throw new Error("The relay connection is closed.");
      const json = JSON.stringify(data).replace(/[^\u0000-\u007f]/g, character =>
        "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
      if (json.length > maxMessage) throw new Error("The connection could not send this update.");
      for (let offset = 0; offset < json.length; offset += frameSize) {
        const last = offset + frameSize >= json.length;
        sendEnvelope((last ? "!" : ".") + json.slice(offset, offset + frameSize));
      }
    }

    function drain() {
      sendTimer = undefined;
      try {
        while (outgoing.length && !stopped) {
          const next = outgoing[0].next();
          if (next.done) outgoing.shift();
          else sendNow(next.value);
          // Pace large batches gently so public relays never drop bursts
          if (outgoing.length) {
            sendTimer = setTimeout(drain, 25);
            return;
          }
        }
      } catch (error) {
        stop(error.message);
      }
    }

    function markOpen() {
      if (stopped || opened) return;
      opened = true;
      resetIdle();
      pingTimer = setInterval(() => {
        if (!stopped) sendEnvelope("p");
      }, 10_000);
      handlers.open();
    }

    if (opened) {
      resetIdle();
      pingTimer = setInterval(() => {
        if (!stopped) sendEnvelope("p");
      }, 10_000);
      queueMicrotask(() => { if (!stopped) handlers.open(); });
    }

    return {
      handleFrame(text) {
        if (stopped || typeof text !== "string" || !text.length) return;
        resetIdle();
        const tag = text[0];
        if (tag === "p") {
          sendEnvelope("q");
          return;
        }
        if (tag === "q") return;
        if (tag === "b") {
          stop(undefined, false);
          return;
        }
        if (tag !== "." && tag !== "!") return;
        if (text.length > frameSize + 1) return stop();
        parts.push(text.slice(1));
        length += text.length - 1;
        if (length > maxMessage || parts.length > Math.ceil(maxMessage / frameSize) + 1) return stop();
        if (tag !== "!") return;
        const json = parts.join("");
        parts = [];
        length = 0;
        let decoded;
        try { decoded = JSON.parse(json); } catch { return stop(); }
        if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return stop();
        handlers.message(decoded);
      },
      markOpen,
      pipe: {
        send(data) {
          if (stopped || !opened) throw new Error("The relay connection is closed.");
          if (outgoing.length) outgoing.push([data][Symbol.iterator]());
          else sendNow(data);
        },
        sendBatch(messages) {
          if (stopped || !opened) throw new Error("The relay connection is closed.");
          outgoing.push(messages[Symbol.iterator]());
          if (sendTimer === undefined) drain();
        },
        close(reason) { stop(reason, true); }
      }
    };
  }

  function hostRelay(code, onConnect) {
    let closed = false;
    const brokerStates = new Map();
    const peers = new Map(); // peerKey -> { session, recvChain }
    let cryptoPromise = roomCrypto(code);

    function connectBroker(url, delay = 2000) {
      if (closed) return;
      cryptoPromise.then(cryptoBox => {
        if (closed) return;
        const hostTopic = `${cryptoBox.prefix}/h/+`;
        const entry = { client: null, retryTimer: null };
        brokerStates.set(url, entry);

        const client = createMqttClient(url, {
          onReady() {
            if (closed) return;
            delay = 2000;
            client.subscribe(hostTopic);
          },
          onPublish(topic, payload) {
            if (closed) return;
            const prefix = `${cryptoBox.prefix}/h/`;
            if (!topic.startsWith(prefix)) return;
            const peerId = topic.slice(prefix.length);
            if (!/^[a-f0-9]{8,24}$/.test(peerId)) return;
            const peerKey = `${url}|${peerId}`;
            const existing = peers.get(peerKey);
            const run = async () => {
              const text = await cryptoBox.unseal(payload);
              if (closed || !text) return;
              if (text.startsWith("h:")) {
                const protocol = text.slice(2);
                const sendTopic = `${cryptoBox.prefix}/g/${peerId}`;
                if (peers.has(peerKey)) {
                  const okBytes = await cryptoBox.seal("o");
                  client.publish(sendTopic, okBytes);
                  return;
                }
                const slot = { session: null, recvChain: Promise.resolve() };
                peers.set(peerKey, slot);
                onConnect(handlers => {
                  const session = createRelayPipe({
                    cryptoBox,
                    sendTopic,
                    client,
                    handlers,
                    alreadyOpen: true,
                    onStop() { peers.delete(peerKey); }
                  });
                  slot.session = session;
                  return session.pipe;
                }, protocol);
                const okBytes = await cryptoBox.seal("o");
                client.publish(sendTopic, okBytes);
                return;
              }
              peers.get(peerKey)?.session?.handleFrame(text);
            };
            if (existing) {
              existing.recvChain = existing.recvChain.then(run).catch(() => {});
            } else {
              run().catch(() => {});
            }
          },
          onClose() {
            if (closed) return;
            for (const [peerKey, slot] of [...peers]) {
              if (peerKey.startsWith(`${url}|`)) {
                slot.session?.pipe.close("The relay connection was interrupted.");
                peers.delete(peerKey);
              }
            }
            entry.retryTimer = setTimeout(() => connectBroker(url, Math.min(delay * 2, 15_000)), delay);
          }
        });
        entry.client = client;
      }).catch(() => {});
    }

    for (const url of relayBrokers) connectBroker(url);

    return {
      close() {
        if (closed) return;
        closed = true;
        for (const entry of brokerStates.values()) {
          clearTimeout(entry.retryTimer);
          entry.client?.close();
        }
        brokerStates.clear();
        for (const slot of peers.values()) {
          slot.session?.pipe.close();
        }
        peers.clear();
      }
    };
  }

  function connectRelay(code, protocol, handlers) {
    let closed = false;
    let chosen = null;
    const attempts = new Map();
    let failedCount = 0;
    const peerId = randomHex(8);

    function closeOthers(keepUrl) {
      for (const [url, item] of [...attempts]) {
        if (url === keepUrl) continue;
        clearInterval(item.helloTimer);
        item.client.close();
        attempts.delete(url);
      }
    }

    function stopAll(reason) {
      if (closed) return;
      closed = true;
      closeOthers(null);
      if (chosen) {
        chosen.session.pipe.close(reason);
        chosen = null;
      } else {
        handlers.close(reason);
      }
    }

    roomCrypto(code).then(cryptoBox => {
      if (closed) return;
      const sendTopic = `${cryptoBox.prefix}/h/${peerId}`;
      const recvTopic = `${cryptoBox.prefix}/g/${peerId}`;

      for (const url of relayBrokers) {
        let recvChain = Promise.resolve();
        const item = { client: null, helloTimer: null };
        const client = createMqttClient(url, {
          onReady() {
            if (closed || chosen) { client.close(); return; }
            client.subscribe(recvTopic);
            const sendHi = () => {
              if (closed || chosen || !client.isReady()) return;
              cryptoBox.seal(`h:${protocol}`).then(sealed => {
                if (!closed && !chosen) client.publish(sendTopic, sealed);
              }).catch(() => {});
            };
            // Small delay after subscribe so broker registers subscription before host replies
            setTimeout(sendHi, 120);
            item.helloTimer = setInterval(sendHi, 1200);
          },
          onPublish(topic, payload) {
            if (closed || topic !== recvTopic) return;
            recvChain = recvChain.then(async () => {
              const text = await cryptoBox.unseal(payload);
              if (closed || !text) return;
              if (!chosen && text === "o") {
                clearInterval(item.helloTimer);
                closeOthers(url);
                const session = createRelayPipe({
                  cryptoBox,
                  sendTopic,
                  client,
                  handlers,
                  alreadyOpen: false,
                  onStop() {
                    closed = true;
                    client.close();
                  }
                });
                chosen = { url, client, session };
                session.markOpen();
                return;
              }
              if (chosen?.url === url) {
                chosen.session.handleFrame(text);
              }
            }).catch(() => {});
          },
          onClose() {
            clearInterval(item.helloTimer);
            attempts.delete(url);
            if (closed) return;
            if (chosen?.url === url) {
              chosen.session.pipe.close("The relay connection was interrupted.");
              chosen = null;
              closed = true;
              return;
            }
            failedCount += 1;
            if (!chosen && failedCount >= relayBrokers.length) {
              stopAll("Could not reach a multiplayer relay server. Check your internet connection and try again.");
            }
          }
        });
        item.client = client;
        attempts.set(url, item);
      }
    }).catch(() => stopAll("Could not start the relay connection."));

    return {
      send(data) {
        if (!chosen) throw new Error("The relay connection is not open yet.");
        chosen.session.pipe.send(data);
      },
      sendBatch(messages) {
        if (!chosen) throw new Error("The relay connection is not open yet.");
        chosen.session.pipe.sendBatch(messages);
      },
      close(reason) {
        stopAll(reason);
      }
    };
  }

  window.PokedexPeer = { open, roomId, transport, hostRelay, connectRelay };
})();
