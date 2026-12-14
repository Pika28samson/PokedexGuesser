(() => {
  "use strict";

  const maxMessage = 768 * 1024;
  const frameSize = 12 * 1024;
  const peerScript = "https://unpkg.com/peerjs@1.5.5/dist/peerjs.min.js";
  const roomId = code => "pokedex-guesser-v2-" + code;
  const relayRefreshMs = 30 * 60_000;
  let loading;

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

  async function relayServer() {
    if (!globalThis.crypto?.subtle) return;
    const provider = "staticauth.openrelay.metered.ca";
    const random = crypto.getRandomValues(new Uint32Array(1))[0].toString(16);
    const username = `${Math.floor(Date.now() / 1000) + 7200}:pokedex-guesser-${random}`;
    const encode = value => new TextEncoder().encode(value);
    try {
      // Open Relay explicitly publishes this static-auth key for public use.
      const key = await crypto.subtle.importKey("raw", encode("openrelayprojectsecret"),
        { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
      const mac = await crypto.subtle.sign("HMAC", key, encode(username));
      const credential = btoa(String.fromCharCode(...new Uint8Array(mac)));
      return {
        urls: [
          `turn:${provider}:443?transport=udp`,
          `turn:${provider}:443?transport=tcp`,
          `turn:${provider}:80?transport=tcp`,
          `turns:${provider}:443?transport=tcp`
        ],
        username, credential
      };
    } catch {
      // PeerJS's built-in ICE servers are still available if signing is unavailable.
    }
  }

  async function open(id) {
    const Peer = await load();
    const defaults = window.peerjs?.util?.defaultConfig;
    const defaultServers = defaults?.iceServers ?? [{ urls: "stun:stun.l.google.com:19302" }];
    const relay = await relayServer();
    const options = { secure: true, config: { ...defaults, iceServers: relay ? [...defaultServers, relay] : defaultServers } };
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
      function ready() {
        if (id) refreshHostRelay(peer, defaultServers);
        finish();
      }
      function failed(error) { finish(error); }
      const timer = setTimeout(() => failed(new Error("Could not reach the multiplayer signalling service.")), 12_000);
      peer.on("open", ready);
      peer.on("error", failed);
    });
  }

  function refreshHostRelay(peer, defaultServers) {
    let refreshedAt = Date.now();
    async function refresh() {
      if (Date.now() - refreshedAt < relayRefreshMs) return;
      refreshedAt = Date.now();
      const relay = await relayServer();
      if (relay && !peer.destroyed) {
        // PeerJS reads this configuration when starting each new connection.
        peer.options.config.iceServers = [...defaultServers, relay];
      }
    }
    const timer = setInterval(refresh, relayRefreshMs);
    document.addEventListener("visibilitychange", refresh);
    peer.once("close", () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    });
  }

  function transport(connection, { message, close, open }) {
    let parts = [];
    let length = 0;
    let stopped = false;
    let disconnectTimer;
    let sendTimer;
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
      outgoing.length = 0;
      observedPeer?.removeEventListener("icecandidate", onCandidate);
      observedPeer?.removeEventListener("icecandidateerror", onCandidateError);
      observedPeer?.removeEventListener("connectionstatechange", checkState);
      observedPeer?.removeEventListener("iceconnectionstatechange", checkState);
      connection.close();
      close(reason);
    }
    function onCandidate({ candidate }) {
      if (candidate?.type === "relay" || /\btyp relay\b/.test(candidate?.candidate ?? "")) relayCandidate = true;
    }
    function onCandidateError({ url, errorCode }) {
      if (/^turns?:/i.test(url ?? "") && errorCode >= 300) relayError = true;
    }
    function checkState() {
      if (stopped) return;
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
      if (!peer || observedPeer === peer) return;
      observedPeer = peer;
      peer.addEventListener("icecandidate", onCandidate);
      peer.addEventListener("icecandidateerror", onCandidateError);
      peer.addEventListener("connectionstatechange", checkState);
      peer.addEventListener("iceconnectionstatechange", checkState);
      queueMicrotask(checkState);
    }
    function onOpen() {
      if (stopped) return;
      watchConnection();
      open();
    }
    watchConnection();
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

  window.PokedexPeer = { open, roomId, transport };
})();
