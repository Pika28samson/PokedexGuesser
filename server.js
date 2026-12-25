"use strict";

const http = require("node:http");
const { readFile } = require("node:fs/promises");
const path = require("node:path");
const { act, createRoom, expirePlayers, join, playerName, problem, snapshot, tick } = require("./static/online-room.js");

const rooms = new Map();
const idleLimit = 2 * 60 * 60 * 1000;
const files = new Map([
  ["/", ["index.html", "text/html"]],
  ["/index.html", ["index.html", "text/html"]],
  ["/service-worker.js", ["service-worker.js", "text/javascript"]],
  ["/static/online.js", ["static/online.js", "text/javascript"]],
  ["/static/online-score.js", ["static/online-score.js", "text/javascript"]],
  ["/static/line-mode.js", ["static/line-mode.js", "text/javascript"]],
  ["/static/larp-roster.js", ["static/larp-roster.js", "text/javascript"]],
  ["/static/online-room.js", ["static/online-room.js", "text/javascript"]],
  ["/static/online-webrtc.js", ["static/online-webrtc.js", "text/javascript"]],
  ["/static/online-doodle.js", ["static/online-doodle.js", "text/javascript"]],
  ["/static/invite-qr.js", ["static/invite-qr.js", "text/javascript"]],
  ["/static/emotes.js", ["static/emotes.js", "text/javascript"]],
  ["/static/emote_frame.webp", ["static/emote_frame.webp", "image/webp"]],
  ...["thumbs_up_01", "cry", "laugh", "angry"].map(name => [`/static/emote_king_${name}.webp`, [`static/emote_king_${name}.webp`, "image/webp"]]),
  ["/static/manifest.json", ["static/manifest.json", "application/manifest+json"]],
  ...["logo", "icon-192", "icon-512"].map(name => [`/static/${name}.png`, [`static/${name}.png`, "image/png"]])
]);

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 512 * 1024) problem(413, "The clue is too large.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  problem(400, "Could not read the request.");
}

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  if (req.method === "POST" && ["/api/rooms", "/api/rooms/join"].includes(url.pathname)) {
    const body = await readBody(req);
    const name = playerName(body.name);
    if (url.pathname === "/api/rooms") {
      if (rooms.size >= 1000) problem(503, "Too many active rooms. Try again shortly.");
      let created;
      do { created = createRoom(name); } while (rooms.has(created.room.code));
      const { room, player } = created;
      rooms.set(room.code, room);
      return send(res, 201, { token: player.token, room: snapshot(room, player) });
    }
    const room = rooms.get(String(body.code).trim().toUpperCase());
    if (!room) problem(404, "Room not found. Check the code.");
    expirePlayers(room, Date.now());
    const player = join(room, name);
    return send(res, 200, { token: player.token, room: snapshot(room, player) });
  }
  const match = /^\/api\/rooms\/([0-9]{6})$/.exec(url.pathname);
  if (match && ["GET", "POST"].includes(req.method)) {
    const body = req.method === "POST" ? await readBody(req) : null;
    const room = rooms.get(match[1]);
    if (!room) problem(404, "This room is no longer available.");
    const player = room.players.find(member => `Bearer ${member.token}` === req.headers.authorization);
    if (!player || player.departed) problem(403, "Your seat in this room is no longer available.");
    player.seen = room.seen = Date.now();
    expirePlayers(room, player.seen);
    if (room.phase === "closed") problem(410, "The host closed the room.");
    tick(room, player.seen);
    const result = body && act(room, player, body);
    if (!body && url.searchParams.get("after") === String(room.revision)) return send(res, 204);
    return send(res, 200, result ? { ...snapshot(room, player), actionResult: result } : snapshot(room, player));
  }
  const file = files.get(url.pathname);
  if (!file || !["GET", "HEAD"].includes(req.method)) problem(404, "Page not found.");
  const content = await readFile(path.join(__dirname, file[0]));
  res.writeHead(200, { "Content-Type": file[1], "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
  res.end(req.method === "GET" ? content : undefined);
}

setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) if (now - room.seen > idleLimit) rooms.delete(code);
}, 60_000).unref();

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    if (!error.status) console.error(error);
    if (!res.headersSent) send(res, error.status || 500, { error: error.status ? error.message : "The server could not complete that request." });
  });
});

if (require.main === module) server.listen(Number(process.env.PORT || 3000), "0.0.0.0");
module.exports = server;
