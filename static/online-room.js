(function (root) {
"use strict";

const { scoreOnlineGuess, validOnlineGuess } = typeof module === "object" && module.exports
  ? require("./online-score.js") : root.PokedexScoring;
const disconnectLimit = 90_000;
const marathonModes = Object.freeze({ shadow: 3, best: 2, stats: 1, shiny: 3, measurements: 2,
  pixel: 3, number: 1, description: 1, "draw-battle": 2, gartic: 2 });
const maxMarathonFrequency = 5;
const maxPlayers = 6;
const garticMinimumPoints = 50;
const doodleModes = new Set(["draw-battle", "gartic"]);
const doodlePhases = ["countdown", "preview", "picking", "drawing", "final-guess", "ranking", "reveal"];
const inkColours = ["#222838", "#ffffff", "#e53d4f", "#f18a31", "#f4ce40", "#39a95c", "#288ce8", "#8450cd", "#ed72aa", "#845632"];
const modes = new Set(["shadow", "pixel", "shiny", "best", "total", "all", "specific", "stats",
  "height", "weight", "number", "description", "question", "marathon", ...doodleModes]);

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
  if (room.players.filter(player => !player.departed).length >= maxPlayers) problem(409, "This room is full.");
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
  if (room.players.some(player => eligible(room, player) && !round.guesses.has(player.id) && !round.timedOut.has(player.id))) return;
  round.results = room.players.filter(player => round.guesses.has(player.id)).map(player => {
    const guess = round.guesses.get(player.id);
    const turn = round.questions.finalTurn ?? round.questions.history.length + 1;
    const result = scoreOnlineGuess(room.mode, round.answer, guess, turn);
    const lostLife = result.lose && player.lives > 0 && player.lives !== null;
    player.score += result.points;
    if (lostLife) player.lives -= 1;
    return { id: player.id, guess, points: result.points, lostLife };
  });
  for (const player of room.players.filter(player => round.timedOut.has(player.id) && !player.departed)) {
    const lostLife = player.lives > 0 && player.lives !== null;
    if (lostLife) player.lives -= 1;
    round.results.push({ id: player.id, points: 0, lostLife, timedOut: true });
  }
  delete round.deadline;
  room.phase = "reveal";
}

function startClock(room, seconds = room.settings.turnSeconds) {
  if (seconds > 0) room.round.deadline = Date.now() + seconds * 1000;
  else delete room.round.deadline;
}

function nextQuestionPlayer(room, previous) {
  const round = room.round;
  const index = round.participants.indexOf(previous);
  const order = [...round.participants.slice(index + 1), ...round.participants.slice(0, index + 1)];
  round.active = order.find(id => !round.guesses.has(id) && !round.timedOut.has(id) && room.players.some(p => p.id === id && eligible(room, p)));
  if (round.active) startClock(room);
  else revealWhenReady(room);
}

function removePlayer(room, player) {
  if (player.id === room.host) {
    room.phase = "closed";
  } else if (room.phase === "lobby" && room.number === undefined) {
    room.players = room.players.filter(member => member !== player);
  } else {
    player.departed = true;
    player.lives = 0;
    if (room.mode === "question" && room.phase === "guessing" && room.round.active === player.id) nextQuestionPlayer(room, player.id);
    else if (doodleModes.has(room.mode)) doodleProgress(room);
    else revealWhenReady(room);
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

function reserveSeat(room, player, now = Date.now()) {
  if (player.departed || player.id === room.host || room.phase === "closed") return;
  player.rejoinUntil ??= now + disconnectLimit;
  touch(room);
}

function resumeSeat(room, token, now = Date.now()) {
  if (typeof token !== "string" || !/^[0-9a-f]{48}$/.test(token) || room.phase === "closed") return;
  const player = room.players.find(member => member.id !== room.host && !member.departed && member.token === token);
  if (!player || (player.rejoinUntil !== undefined && player.rejoinUntil <= now)) return;
  delete player.rejoinUntil;
  player.seen = now;
  touch(room);
  return player;
}

function expireReservedSeats(room, now = Date.now()) {
  for (const player of room.players) {
    if (!player.departed && player.rejoinUntil !== undefined && player.rejoinUntil <= now) {
      delete player.rejoinUntil;
      removePlayer(room, player);
    }
  }
}

function snapshot(room, player) {
  const round = room.round;
  const result = {
    phase: room.phase, code: room.code, revision: room.revision, host: room.host, me: player.id,
    mode: room.mode, matchMode: room.matchMode ?? room.mode, settings: room.settings, sequence: room.sequence, number: room.number,
    players: room.players.map(({ id, name, avatar, score, wins, total, lives, departed }) =>
      ({ id, name, avatar, score, wins, total, lives, departed }))
  };
  if (round?.doodle && doodlePhases.includes(room.phase)) {
    result.doodle = doodleSnapshot(room, player);
    if (room.phase === "reveal") result.last = lastRound(room);
    return result;
  }
  if (round && ["guessing", "reveal"].includes(room.phase)) {
    result.clue = round.clue;
    result.answered = [...round.guesses.keys(), ...round.timedOut];
    result.waitingFor = room.players.filter(member => eligible(room, member) && !result.answered.includes(member.id)).map(member => member.id);
    result.secondsLeft = secondsLeft(round);
    if (room.mode === "question") {
      result.questions = { ...round.questions, limits: round.limits, active: round.active };
    }
    if (room.phase === "reveal") {
      result.answer = round.answer;
      result.results = round.results;
      result.last = lastRound(room);
    }
  }
  return result;
}

function secondsLeft(round) {
  return round.deadline === undefined ? undefined : Math.max(0, (round.deadline - Date.now()) / 1000);
}

function lastRound(room) {
  const remaining = room.players.filter(player => !player.departed && player.lives !== 0).length;
  if (room.settings.rounds > 0 && room.number >= room.settings.rounds) return true;
  if (room.matchMode === "marathon") return !marathonOptions(room.settings.marathonWeights, remaining).length;
  return remaining < (doodleModes.has(room.mode) ? 3 : 1);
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
  if (doodleModes.has(room.mode)) return openDoodle(room, body);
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
    if (!target || ![target.value, target.tolerance].every(Number.isFinite) || target.tolerance <= 0) {
      problem(400, "Invalid numeric clue.");
    }
    answer.target = { value: target.value, tolerance: target.tolerance };
  }
  if (room.mode === "shiny") {
    const { colour, shiny, marker } = body.answer;
    if (typeof colour !== "string" || !/^#[0-9a-f]{6}$/i.test(colour)) problem(400, "Invalid shiny clue.");
    answer.colour = colour;
    if (typeof shiny === "string" && shiny.length < 512) answer.shiny = shiny;
    if ([marker?.x, marker?.y, marker?.aspect].every(Number.isFinite)) {
      answer.marker = { x: marker.x, y: marker.y, aspect: marker.aspect };
      if (answer.id === 10190 && marker.flip === true) answer.marker.flip = true;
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
    clue: body.clue, answer, questions: { used: Object.create(null), history: [] }, questionBank: questions,
    limits: Object.fromEntries([...questions].map(([id, answers]) => [id, answers.length])),
    guesses: new Map(), timedOut: new Set(),
    participants: room.players.filter(player => !player.departed && player.lives !== 0).map(player => player.id)
  };
  room.phase = "guessing";
  if (room.mode === "question" && room.round.participants.length) {
    const order = room.round.participants;
    nextQuestionPlayer(room, order[(room.number - 2 + order.length) % order.length]);
  } else if (room.round.participants.length) startClock(room);
  else revealWhenReady(room);
}

const maxStrokes = 2400;
const nameKey = name => name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9\u2640\u2642]/g, "")
  .replace(/\u2640/g, "f").replace(/\u2642/g, "m");

function openDoodle(room, body) {
  const gartic = room.mode === "gartic";
  const options = body.options;
  if (!Array.isArray(options) || options.length !== (gartic ? 4 : 1) ||
      !options.every(name => typeof name === "string" && name.length <= 80 && nameKey(name)) ||
      new Set(options.map(nameKey)).size !== options.length ||
      (gartic ? !Array.isArray(body.pokemonIds) || body.pokemonIds.length !== options.length ||
        !body.pokemonIds.every(id => integer(id) && id > 0) : !integer(body.pokemonId) || body.pokemonId < 1)) {
    problem(400, "Could not prepare the drawing prompts.");
  }
  const participants = room.players.filter(player => !player.departed && player.lives !== 0).map(player => player.id);
  if (participants.length < 3) return room.matchMode === "marathon" ? prepareRound(room) : finishGame(room);
  const drawer = gartic ? participants[Math.floor(Math.random() * participants.length)] : undefined;
  room.round = { doodle: true, participants, drawer, options, prompt: gartic ? undefined : options[0],
    pokemonId: gartic ? undefined : body.pokemonId, drawings: new Map(), ready: new Set(), ballots: new Map(), results: [] };
  if (gartic) {
    room.round.pokemonIds = body.pokemonIds;
    room.round.attempts = new Map();
    room.round.finalAttempts = new Set();
  }
  room.phase = gartic ? "picking" : "countdown";
  startClock(room, gartic ? Math.min(15, room.settings.turnSeconds) : 3);
}

function doodleMembers(room) {
  return room.players.filter(player => eligible(room, player));
}

function doodleSnapshot(room, player) {
  const round = room.round;
  const reveal = room.phase === "reveal";
  const gartic = room.mode === "gartic";
  const isDrawer = player.id === round.drawer;
  const canSeePreview = !gartic || isDrawer;
  const showGallery = !gartic && (room.phase === "ranking" || reveal);
  const eligibleIds = showGallery && !reveal ? new Set(doodleMembers(room).map(member => member.id)) : null;
  const gallery = showGallery ? [...round.gallery].filter(([, id]) => !eligibleIds || eligibleIds.has(id)) : [];
  const waitingFor = doodleMembers(room).filter(member => {
    if (room.phase === "ranking") return !round.ballots.has(member.id);
    if (room.phase === "drawing" && !gartic) return !round.ready.has(member.id);
    return room.phase === "final-guess" && member.id !== round.drawer && !round.finalAttempts.has(member.id) &&
      !round.results.some(result => result.id === member.id);
  }).map(member => member.id);
  if (showGallery && reveal) {
    const points = new Map(round.results.map(result => [result.id, result.points]));
    gallery.sort(([, a], [, b]) => (points.get(b) ?? -1) - (points.get(a) ?? -1));
  } else if (eligibleIds?.has(player.id)) {
    const ownIndex = gallery.findIndex(([, id]) => id === player.id);
    if (ownIndex !== -1) gallery.push(gallery.splice(ownIndex, 1)[0]);
  }
  return {
    drawer: round.drawer, participants: round.participants, secondsLeft: secondsLeft(round),
    options: isDrawer && room.phase === "picking" ? round.options : undefined,
    prompt: (!gartic && room.phase !== "countdown") || isDrawer || reveal ? round.prompt : undefined,
    ready: [...round.ready], voted: [...round.ballots.keys()],
    waitingFor, ownStrokes: room.phase === "drawing" ? round.drawings.get(player.id) : undefined,
    pokemonId: showGallery || (canSeePreview && room.phase === "preview") ? round.pokemonId : undefined,
    previewSpriteId: canSeePreview && room.phase === "countdown" ? round.pokemonId : undefined,
    gallery: showGallery ? gallery.map(([drawing]) => drawing) : undefined,
    ownDrawing: gallery.find(([, id]) => id === player.id)?.[0],
    drawings: showGallery ? Object.fromEntries(gallery.map(([drawing, id]) => [drawing, round.drawings.get(id) || []]))
      : gartic && room.phase !== "picking" ? Object.fromEntries(round.drawings) : undefined,
    attempts: round.attempts?.get(player.id) || 0,
    finalUsed: round.finalAttempts?.has(player.id) || false,
    solved: gartic && round.results.some(result => result.id === player.id && player.id !== round.drawer),
    firstGuesser: round.firstGuesser,
    results: reveal ? round.results : undefined
  };
}

function pickDoodle(room, choice) {
  const round = room.round;
  round.prompt = round.options[choice];
  round.pokemonId = round.pokemonIds[choice];
  room.phase = "countdown";
  startClock(room, 3);
}

function advanceDoodlePreview(room) {
  room.phase = room.phase === "countdown" ? "preview" : "drawing";
  startClock(room, room.phase === "preview" ? 5 : room.settings.turnSeconds);
}

function rankDoodles(room) {
  const round = room.round;
  const members = doodleMembers(room);
  const totals = new Map(members.map(player => [player.id, 0]));
  const hasVotes = members.some(player => round.ballots.has(player.id));
  for (const { id: voter } of members) {
    const ranked = round.ballots.get(voter)?.filter(id => totals.has(id)) || [];
    const ranks = new Map(ranked.map((id, index) => [id, index + 1]));
    // A missing ballot contributes the middle rank to each other drawing.
    for (const [id, total] of totals) {
      if (id !== voter) totals.set(id, total + (ranks.get(id) ?? members.length / 2));
    }
  }
  const tally = [...totals.values()].sort((a, b) => a - b);
  const placementPoints = [120, 80, 60, 40, 20];
  round.results = members.map(player => {
    const total = totals.get(player.id);
    const last = hasVotes && total === tally.at(-1);
    const points = hasVotes && !last ? placementPoints[tally.indexOf(total)] : 0;
    const lostLife = last && player.lives !== null;
    if (lostLife) player.lives -= 1;
    player.score += points;
    return { id: player.id, points, lostLife };
  });
  delete round.deadline;
  room.phase = "reveal";
}

function awardGartic(room, guesser, deduction) {
  const round = room.round;
  if (!round.results.length) {
    const drawer = room.players.find(player => player.id === round.drawer);
    drawer.score += round.basePoints;
    round.results.push({ id: drawer.id, points: round.basePoints });
  }
  const points = Math.max(garticMinimumPoints, Math.round(round.basePoints * (100 - deduction) / 100));
  guesser.score += points;
  round.results.push({ id: guesser.id, points, deduction });
}

function startGarticFinalGuess(room) {
  room.round.basePoints ??= 50;
  room.phase = "final-guess";
  startClock(room, room.settings.turnSeconds / 2);
}

function finishGartic(room) {
  const round = room.round;
  round.prompt ??= round.options[0];
  delete round.deadline;
  room.phase = "reveal";
}

function doodleProgress(room, expired = false) {
  const round = room.round;
  if (!round?.doodle || !doodlePhases.includes(room.phase) || room.phase === "reveal") return;
  const members = doodleMembers(room);
  if (room.mode === "gartic") {
    const drawerPresent = members.some(player => player.id === round.drawer);
    if (room.phase === "final-guess") {
      if (expired || members.every(player => player.id === round.drawer || round.finalAttempts.has(player.id) ||
        round.results.some(result => result.id === player.id))) finishGartic(room);
    } else if (!drawerPresent || members.length < 3 || expired) {
      if (room.phase === "drawing") startGarticFinalGuess(room);
      else if (!drawerPresent || members.length < 3) finishGartic(room);
      else if (room.phase === "picking") pickDoodle(room, 0);
      else advanceDoodlePreview(room);
    }
  } else if (["countdown", "preview"].includes(room.phase) && expired && members.length >= 3) {
    advanceDoodlePreview(room);
  } else if ((room.phase !== "ranking" && members.length < 3) ||
      (room.phase === "drawing" && (expired || members.every(player => round.ready.has(player.id))))) {
    const shuffled = members.map(player => player.id);
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    round.gallery = new Map(shuffled.map(id => [randomHex(8), id]));
    if (members.length < 3) rankDoodles(room);
    else {
      room.phase = "ranking";
      startClock(room);
    }
  } else if (room.phase === "ranking" && (expired || members.length < 3 || members.every(player => round.ballots.has(player.id)))) {
    rankDoodles(room);
  }
}

function doodleAction(room, player, body) {
  const round = room.round;
  if (!round?.doodle || body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This drawing turn is no longer available.");
  const gartic = room.mode === "gartic";
  const drawer = player.id === round.drawer;
  switch (body.action) {
    case "pick-doodle":
      requirePhase(room, "picking");
      if (!drawer || !integer(body.choice) || !round.options[body.choice]) problem(400, "Choose one of your Pokémon prompts.");
      pickDoodle(room, body.choice);
      break;
    case "ink": {
      requirePhase(room, "drawing");
      if ((gartic && !drawer) || round.ready.has(player.id)) problem(409, "Drawing is locked.");
      const strokes = body.strokes;
      const saved = round.drawings.get(player.id) || [];
      if (body.undoTo !== undefined) {
        if (strokes !== undefined || !integer(body.undoTo) || body.undoTo > saved.length) problem(400, "Invalid undo position.");
        saved.length = body.undoTo;
      } else if (strokes === null) round.drawings.delete(player.id);
      else {
        if (!Array.isArray(strokes) || strokes.length < 1 || strokes.length > 64 || !strokes.every(stroke =>
          Array.isArray(stroke) && stroke.length === 6 && stroke.every(integer) && stroke[0] < inkColours.length &&
          stroke[1] >= 1 && stroke[1] <= 40 && stroke.slice(2).every(value => value <= 1000))) problem(400, "Invalid drawing update.");
        if (saved.length + strokes.length > maxStrokes) problem(409, "This canvas has reached its drawing limit.");
        saved.push(...strokes);
        round.drawings.set(player.id, saved);
      }
      break;
    }
    case "ready-doodle":
      requirePhase(room, "drawing");
      if (gartic) problem(409, "The turn ends when someone guesses correctly.");
      round.ready.add(player.id);
      break;
    case "rank-doodle": {
      requirePhase(room, "ranking");
      const others = doodleMembers(room).map(member => member.id).filter(id => id !== player.id);
      if (!Array.isArray(body.order) || body.order.length !== others.length || new Set(body.order).size !== others.length ||
          !body.order.every(id => others.includes(round.gallery.get(id))) || round.ballots.has(player.id)) problem(400, "Rank every other drawing once.");
      round.ballots.set(player.id, body.order.map(id => round.gallery.get(id)));
      break;
    }
    case "guess-doodle": {
      requirePhase(room, "drawing", "final-guess");
      if (!gartic || drawer || typeof body.guess !== "string" || body.guess.length > 80 || !nameKey(body.guess)) problem(400, "Enter a Pokémon name.");
      if (body.phase !== room.phase) problem(409, "The guessing phase has changed.");
      const final = room.phase === "final-guess";
      if (final && (round.finalAttempts.has(player.id) || round.results.some(result => result.id === player.id))) {
        problem(409, "You have used your final guess.");
      }
      const attempts = (round.attempts.get(player.id) || 0) + 1;
      round.attempts.set(player.id, attempts);
      if (final) round.finalAttempts.add(player.id);
      const correct = nameKey(body.guess) === nameKey(round.prompt);
      if (correct) {
        if (!final) round.basePoints = room.settings.turnSeconds ? 50 + Math.round(100 * Math.min(1, secondsLeft(round) / room.settings.turnSeconds)) : 150;
        awardGartic(room, player, final ? 60 : Math.min(40, Math.max(0, attempts - 2) * 10));
        if (!final) {
          round.firstGuesser = player.id;
          startGarticFinalGuess(room);
        }
      }
      if (final || correct) {
        doodleProgress(room);
        touch(room);
      }
      return { correct, attempts };
    }
  }
  doodleProgress(room);
  return true;
}

function tick(room, now = Date.now()) {
  const round = room.round;
  if (!round || round.deadline === undefined || now < round.deadline || room.phase === "closed") return false;
  if (round.doodle) doodleProgress(room, true);
  else if (room.phase === "guessing") {
    if (room.mode === "question") {
      round.timedOut.add(round.active);
      nextQuestionPlayer(room, round.active);
    } else {
      for (const player of room.players) if (eligible(room, player) && !round.guesses.has(player.id)) round.timedOut.add(player.id);
      revealWhenReady(room);
    }
  } else return false;
  touch(room);
  return true;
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

function requireMode(room, mode) {
  if (!modes.has(mode)) problem(400, "Select an available game mode.");
  if (doodleModes.has(mode) && room.players.filter(member => !member.departed).length < 3) problem(400, "Doodle needs at least three players.");
}

function marathonWeight(weights, mode) {
  if (mode === "best" && !Object.hasOwn(weights ?? {}, mode)) return weights?.specific;
  return weights?.[mode];
}

function marathonOptions(weights, players) {
  if (!players) return [];
  return Object.keys(marathonModes).map(mode => [mode, marathonWeight(weights, mode)])
    .filter(([mode, weight]) => weight > 0 && (players >= 3 || !doodleModes.has(mode)));
}

function prepareRound(room) {
  if (room.matchMode === "marathon") {
    const count = room.players.filter(member => !member.departed && member.lives !== 0).length;
    const mode = pickMarathonMode(room.settings.marathonWeights, count);
    if (!mode) return finishGame(room);
    room.mode = mode;
  }
  room.phase = "preparing";
  room.round = undefined;
  room.sequence += 1;
}

function pickMarathonMode(weights, players) {
  const options = marathonOptions(weights, players);
  let choice = Math.random() * options.reduce((total, [, weight]) => total + weight, 0);
  const mode = options.find(([, weight]) => (choice -= weight) < 0)?.[0];
  return mode === "measurements" ? (Math.random() < .5 ? "height" : "weight") : mode;
}

function startGame(room) {
  room.players.forEach(member => {
    member.score = 0;
    member.lives = member.departed ? 0 : (room.matchMode ?? room.mode) === "gartic" ? null : room.settings.lives || null;
  });
  room.round = undefined;
  room.number = 1;
  prepareRound(room);
}

function act(room, player, body) {
  tick(room);
  if (["lock", "lobby", "modes", "setup", "mode", "clue", "next", "again", "end", "kick"].includes(body.action) && player.id !== room.host) {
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
      room.phase = "modes";
      break;
    case "lobby":
      requirePhase(room, "modes");
      room.phase = "lobby";
      break;
    case "modes":
      requirePhase(room, "setup", "finished");
      room.phase = "modes";
      break;
    case "setup": {
      requirePhase(room, "setup");
      requireMode(room, room.mode);
      const turnSeconds = body.turnSeconds ?? 60;
      if (!integer(body.lives) || !integer(body.rounds) || !integer(turnSeconds) || (turnSeconds !== 0 && turnSeconds < 5) || turnSeconds > 600) problem(400, "Enter valid settings. Turn time must be 0 for unlimited or 5 to 600 seconds.");
      const settings = { lives: body.lives, rounds: body.rounds, turnSeconds, stats: room.stats };
      if (room.mode === "marathon") {
        const weights = Object.fromEntries(Object.keys(marathonModes).map(mode => [mode, marathonWeight(body.marathonWeights, mode)]));
        if (!Object.values(weights).every(weight => integer(weight) && weight <= maxMarathonFrequency)) {
          problem(400, "Set each Marathon frequency to a whole number from 0 to 5.");
        }
        if (!marathonOptions(weights, room.players.filter(member => !member.departed).length).length) problem(400, "Set at least one available Marathon mode above 0.");
        settings.marathonWeights = weights;
      }
      room.settings = settings;
      startGame(room);
      break;
    }
    case "mode": {
      requirePhase(room, "modes");
      const { mode, stats } = body;
      requireMode(room, mode);
      if (mode === "specific" && (!Array.isArray(stats) || !stats.length || stats.length > 6 ||
          stats.some(stat => !["hp", "attack", "defense", "special-attack", "special-defense", "speed"].includes(stat)))) {
        problem(400, "Choose at least one stat.");
      }
      room.mode = mode;
      room.matchMode = mode;
      room.stats = mode === "specific" ? [...new Set(stats)] : [];
      room.phase = "setup";
      break;
    }
    case "again":
      requirePhase(room, "finished");
      requireMode(room, room.matchMode ?? room.mode);
      startGame(room);
      break;
    case "clue":
      openRound(room, body);
      break;
    case "ask":
    case "guess": {
      requirePhase(room, "guessing");
      if (body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This question is no longer available.");
      const round = room.round;
      if (round.guesses.has(player.id) || round.timedOut.has(player.id)) problem(409, "Your turn is already complete.");
      if (room.mode === "question" && round.active !== player.id) problem(409, "Wait for your turn.");
      if (body.action === "guess") {
        if (!validOnlineGuess(room.mode, body.guess)) problem(400, "Enter a valid guess.");
        if (room.mode === "question" && !round.questions.finalTurn && body.guess.id === round.answer.id) {
          round.questions.finalTurn = round.questions.history.length + 1;
          round.questions.firstSolver = player.id;
          round.guesses.clear();
          round.timedOut.clear();
        }
        round.guesses.set(player.id, body.guess);
        if (room.mode === "question") nextQuestionPlayer(room, player.id);
        else revealWhenReady(room);
        break;
      }
      if (room.mode !== "question") problem(409, "Clues are unavailable in this mode.");
      const state = round.questions;
      const used = state.used[body.question] || 0;
      const answer = round.questionBank.get(body.question)?.[used];
      if (state.finalTurn || state.history.length >= 9 || !answer) problem(409, "Choose an available clue or submit your guess.");
      state.used[body.question] = used + 1;
      state.history.push(answer);
      nextQuestionPlayer(room, player.id);
      break;
    }
    case "ink":
    case "pick-doodle":
    case "ready-doodle":
    case "rank-doodle":
    case "guess-doodle":
      if (body.action === "guess-doodle") return doodleAction(room, player, body);
      doodleAction(room, player, body);
      break;
    case "next":
      requirePhase(room, "reveal");
      if (body.sequence !== room.sequence) problem(409, "This question is no longer current.");
      if (snapshot(room, player).last) {
        finishGame(room);
      } else {
        room.number += 1;
        prepareRound(room);
      }
      break;
    case "end":
      requirePhase(room, "preparing", "guessing", ...doodlePhases);
      if (body.sequence !== room.sequence) problem(409, "This game is no longer current.");
      finishGame(room);
      break;
    case "kick": {
      requirePhase(room, "lobby");
      const member = room.players.find(candidate => candidate.id === body.playerId && !candidate.departed);
      if (!member || member.id === room.host) problem(400, "Choose a guest in the lobby to remove.");
      removePlayer(room, member);
      return member.id;
    }
    case "leave":
      removePlayer(room, player);
      return;
    default:
      problem(400, "Unknown room action.");
  }
  touch(room);
}

const api = { act, createRoom, doodleModes, expirePlayers, expireReservedSeats, garticMinimumPoints, inkColours, isAvatar, join, marathonModes, marathonOptions, maxMarathonFrequency, maxPlayers, maxStrokes,
  marathonWeight, pickMarathonMode, playerName, problem, removePlayer, requirePhase, reserveSeat, resumeSeat, snapshot, tick };
if (typeof module === "object" && module.exports) module.exports = api;
else root.PokedexRooms = api;
})(globalThis);
