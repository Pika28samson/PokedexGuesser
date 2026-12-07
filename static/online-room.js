(function (root) {
"use strict";

const { scoreOnlineGuess, validOnlineGuess } = typeof module === "object" && module.exports
  ? require("./online-score.js") : root.PokedexScoring;
const disconnectLimit = 90_000;
const modes = new Set(["shadow", "pixel", "shiny", "best", "total", "all", "specific", "stats",
  "height", "weight", "number", "description", "question"]);

function randomHex(size) {
  return Array.from(crypto.getRandomValues(new Uint8Array(size)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function problem(status, message) {
  throw Object.assign(new Error(message), { status });
}

function playerName(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 40) {
    problem(400, "Enter a name of up to 40 characters.");
  }
  return value.trim();
}

function isAvatar(value) {
  if (typeof value !== "string" || value.length > 32768 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  return value.startsWith("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABA");
}

function setProfile(player, body) {
  const name = playerName(body.name);
  if (body.avatar !== undefined && body.avatar !== null && !isAvatar(body.avatar)) {
    problem(400, "The drawing could not be saved.");
  }
  player.name = name;
  if (body.avatar !== undefined) player.avatar = body.avatar;
}

function touch(room) {
  room.revision += 1;
}

function join(room, name) {
  const player = {
    id: randomHex(8), token: randomHex(24),
    name, seen: Date.now(), departed: false, score: 0, wins: 0, total: 0, lives: 0
  };
  room.players.push(player);
  touch(room);
  return player;
}

function createRoom(name) {
  const digits = new Uint32Array(1);
  do { crypto.getRandomValues(digits); } while (digits[0] >= 4_294_000_000);
  const code = String(digits[0] % 1_000_000).padStart(6, "0");
  const room = { code, phase: "lobby", players: [], revision: 0, sequence: 0, seen: Date.now() };
  const host = join(room, name);
  room.host = host.id;
  return { room, player: host };
}

function eligible(room, player) {
  return !player.departed && player.lives !== 0 && room.round.participants.includes(player.id);
}

function revealWhenReady(room) {
  if (room.phase !== "guessing") return;
  const round = room.round;
  if (room.players.some(player => eligible(room, player) && !round.guesses.has(player.id))) return;
  round.results = room.players.filter(player => round.guesses.has(player.id)).map(player => {
    const guess = round.guesses.get(player.id);
    const turn = (round.questions.get(player.id)?.history.length || 0) + 1;
    const result = scoreOnlineGuess(room.mode, round.answer, guess, turn);
    const lostLife = result.lose && player.lives > 0 && player.lives !== null;
    player.score += result.points;
    if (lostLife) player.lives -= 1;
    return { id: player.id, guess, points: result.points, lostLife };
  });
  room.phase = "reveal";
}

function removePlayer(room, player) {
  if (player.id === room.host) {
    room.phase = "closed";
  } else if (room.phase === "lobby") {
    room.players = room.players.filter(member => member !== player);
  } else {
    player.departed = true;
    player.lives = 0;
    revealWhenReady(room);
  }
  touch(room);
}

function expirePlayers(room, now) {
  if (room.phase === "closed") return;
  for (const player of room.players) {
    if (!player.departed && now - player.seen > disconnectLimit) removePlayer(room, player);
    if (room.phase === "closed") break;
  }
}

function snapshot(room, player) {
  const round = room.round;
  const result = {
    phase: room.phase, code: room.code, revision: room.revision, host: room.host, me: player.id,
    mode: room.mode, settings: room.settings, sequence: room.sequence, number: room.number,
    players: room.players.map(({ id, name, avatar, score, wins, total, lives, departed }) =>
      ({ id, name, avatar, score, wins, total, lives, departed }))
  };
  if (round && ["guessing", "reveal"].includes(room.phase)) {
    result.clue = round.clue;
    result.answered = [...round.guesses.keys()];
    result.waiting = room.players.filter(member => eligible(room, member) && !round.guesses.has(member.id)).length;
    if (room.mode === "question") {
      const state = round.questions.get(player.id);
      result.questions = { used: state?.used || {}, history: state?.history || [], limits: round.limits };
    }
    if (room.phase === "reveal") {
      result.answer = round.answer;
      result.results = round.results;
      result.last = (room.settings.rounds > 0 && room.number >= room.settings.rounds)
        || !room.players.some(member => !member.departed && member.lives !== 0);
    }
  }
  return result;
}

function requirePhase(room, ...phases) {
  if (!phases.includes(room.phase)) problem(409, "The room has already moved on.");
}

function integer(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function openRound(room, body) {
  requirePhase(room, "preparing");
  if (body.sequence !== room.sequence) problem(409, "This question is no longer current.");
  if (!body.clue || typeof body.clue !== "object" || !integer(body.answer?.id) || !integer(body.answer?.speciesId)) {
    problem(400, "Could not prepare this clue.");
  }
  const answer = { id: body.answer.id, speciesId: body.answer.speciesId };
  if (typeof body.answer.sprite === "string" && body.answer.sprite.length < 512) answer.sprite = body.answer.sprite;
  if (room.mode === "all") {
    const stats = body.answer.stats;
    if (!Array.isArray(stats) || stats.length !== 6 || !stats.every(integer)) problem(400, "Could not prepare the stats answer.");
    answer.stats = stats;
  }
  if (["best", "total", "specific", "height", "weight"].includes(room.mode)) {
    const target = body.answer.target;
    if (!target || ![target.value, target.tolerance, target.exact].every(Number.isFinite)
        || target.tolerance <= 0 || target.exact < 0 || target.exact > 100) problem(400, "Invalid numeric clue.");
    answer.target = { value: target.value, tolerance: target.tolerance, exact: target.exact };
  }
  if (room.mode === "shiny") {
    const { colour, shiny, marker } = body.answer;
    if (typeof colour !== "string" || !/^#[0-9a-f]{6}$/i.test(colour)) problem(400, "Invalid shiny clue.");
    answer.colour = colour;
    if (typeof shiny === "string" && shiny.length < 512) answer.shiny = shiny;
    if ([marker?.x, marker?.y, marker?.aspect].every(Number.isFinite)) {
      answer.marker = { x: marker.x, y: marker.y, aspect: marker.aspect };
    }
  }
  const questions = new Map();
  if (room.mode === "question") {
    for (const id of ["type", "region", "evolution", "letter", "color", "size", "ability"]) {
      const answers = body.questions?.[id];
      if (!Array.isArray(answers) || answers.length > 9 || !answers.every(value => typeof value === "string" && value.length < 300)) {
        problem(400, "Could not prepare the questions.");
      }
      questions.set(id, answers);
    }
  }
  room.round = {
    clue: body.clue, answer, questions: new Map(), questionBank: questions,
    limits: Object.fromEntries([...questions].map(([id, answers]) => [id, answers.length])),
    guesses: new Map(),
    participants: room.players.filter(player => !player.departed && player.lives !== 0).map(player => player.id)
  };
  room.phase = "guessing";
}

function finishGame(room) {
  const members = room.players.filter(member => !member.departed);
  const best = Math.max(...members.map(member => member.score));
  members.forEach(member => {
    member.total += member.score;
    if (member.score === best) member.wins += 1;
  });
  room.round = undefined;
  room.phase = "finished";
}

function act(room, player, body) {
  if (["lock", "setup", "mode", "clue", "next", "again", "end"].includes(body.action) && player.id !== room.host) {
    problem(403, "Only the host can do that.");
  }
  switch (body.action) {
    case "name":
      requirePhase(room, "lobby");
      setProfile(player, body);
      break;
    case "lock":
      requirePhase(room, "lobby");
      setProfile(player, body);
      room.phase = "setup";
      break;
    case "setup":
      requirePhase(room, "setup", "modes", "finished");
      if (body.lives === undefined) {
        room.phase = "setup";
        break;
      }
      if (!integer(body.lives) || !integer(body.rounds)) problem(400, "Enter valid game settings.");
      room.settings = { lives: body.lives, rounds: body.rounds };
      room.phase = "modes";
      break;
    case "mode":
    case "again": {
      requirePhase(room, body.action === "mode" ? "modes" : "finished");
      const mode = body.action === "again" ? room.mode : body.mode;
      if (!modes.has(mode)) problem(400, "Select an available game mode.");
      const stats = body.action === "again" ? room.stats : body.stats;
      if (mode === "specific" && (!Array.isArray(stats) || !stats.length || stats.length > 6 ||
          stats.some(stat => !["hp", "attack", "defense", "special-attack", "special-defense", "speed"].includes(stat)))) {
        problem(400, "Choose at least one stat.");
      }
      room.mode = mode;
      room.stats = mode === "specific" ? [...new Set(stats)] : [];
      room.settings.stats = room.stats;
      room.players.forEach(member => {
        member.score = 0;
        member.lives = member.departed ? 0 : room.settings.lives || null;
      });
      room.number = 1;
      room.sequence += 1;
      room.phase = "preparing";
      break;
    }
    case "clue":
      openRound(room, body);
      break;
    case "ask":
    case "guess": {
      requirePhase(room, "guessing");
      if (body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This question is no longer available.");
      const round = room.round;
      if (round.guesses.has(player.id)) problem(409, "Your guess is already locked.");
      if (body.action === "guess") {
        if (!validOnlineGuess(room.mode, body.guess)) problem(400, "Enter a valid guess.");
        round.guesses.set(player.id, body.guess);
        revealWhenReady(room);
        break;
      }
      if (room.mode !== "question") problem(409, "Clues are unavailable in this mode.");
      const state = round.questions.get(player.id) || { used: Object.create(null), history: [] };
      const used = state.used[body.question] || 0;
      const answer = round.questionBank.get(body.question)?.[used];
      if (state.history.length >= 9 || !answer) problem(409, "Choose an available clue or submit your guess.");
      state.used[body.question] = used + 1;
      state.history.push(answer);
      round.questions.set(player.id, state);
      break;
    }
    case "next":
      requirePhase(room, "reveal");
      if (body.sequence !== room.sequence) problem(409, "This question is no longer current.");
      if (snapshot(room, player).last) {
        finishGame(room);
      } else {
        room.number += 1;
        room.sequence += 1;
        room.phase = "preparing";
      }
      break;
    case "end":
      requirePhase(room, "preparing", "guessing", "reveal");
      if (body.sequence !== room.sequence) problem(409, "This game is no longer current.");
      finishGame(room);
      break;
    case "leave":
      removePlayer(room, player);
      return;
    default:
      problem(400, "Unknown room action.");
  }
  touch(room);
}

const api = { act, createRoom, expirePlayers, isAvatar, join, playerName, problem, removePlayer, requirePhase, snapshot };
if (typeof module === "object" && module.exports) module.exports = api;
else root.PokedexRooms = api;
})(globalThis);
