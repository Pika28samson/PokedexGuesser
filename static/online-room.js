(function (root) {
"use strict";

const { scoreOnlineGuess, scoreChoiceGuess, sameStats, validOnlineGuess, hyperDemon, choiceModes, speciesGuessModes, matchesPokemonGuess, lineStageScore, lineAnimationScore } = typeof module === "object" && module.exports
  ? require("./online-score.js") : root.PokedexScoring;
const { validLineData, animationSchedule } = typeof module === "object" && module.exports
  ? require("./line-mode.js") : root.PokedexLine;
const { defaultLevel: defaultLarpLevel, validLevel: validLarpLevel } = typeof module === "object" && module.exports
  ? require("./larp-roster.js") : root.PokedexLarp;
const disconnectLimit = 90_000;
const marathonModes = Object.freeze({ shadow: 3, best: 2, stats: 1, shiny: 3, measurements: 2,
  pixel: 3, number: 1, description: 1, "draw-battle": 2, gartic: 2 });
const maxMarathonFrequency = 5;
const maxPlayers = 6;
const garticMinimumPoints = 50;
const counterThreshold = 50;
const counterStreak = 3;
const counterChoiceStreak = 5;
const counterResponseTime = 10_000;
const counterExtraTime = 5_000;
const counterBlockTimeBonus = 1_000;
const counterMaxExtraAnswers = 3;
const counterMaxStack = 5;
const counterStackGrace = 5_000;
const counterParalysisBaseTime = 5_000;
const counterParalysisPerAnswer = 5_000;
const counterImmunityTime = 15_000;
const counterRecoveryTime = 10_000;
const counterCooldown = 15_000;
const counterLeadTime = 30_000;
const counterLeadCheckInterval = 250;
const phoneMode = "gartic-phone";
const doodleModes = new Set(["draw-battle", "gartic", phoneMode]);
const referenceModes = new Set(["draw-battle", "gartic", "marathon"]);
const doodleMinimumPlayers = 2;
const doodleChoiceCount = 4;
const maxPhoneDescription = 240;
const maxDoodleVoteSeconds = 60;
const doodlePhases = ["countdown", "preview", "picking", "drawing", "describing", "phone-guess", "final-guess", "ranking", "reveal"];
const inkColours = ["#222838", "#ffffff", "#e53d4f", "#f18a31", "#f4ce40", "#39a95c", "#288ce8", "#8450cd", "#ed72aa", "#845632"];
const modes = new Set(["shadow", "line", "pixel", "shiny", "best", "total", "all", "specific", "stats",
  "height", "weight", "number", "description", "question", "marathon", ...doodleModes]);
const votableModes = new Set(["shadow", "line", "battle", "shiny", "measurements", "pixel", "dex", "doodle", "marathon"]);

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

function lobbyNameKey(name) {
  return name.normalize("NFC").toLowerCase();
}

function isAvatar(value) {
  if (typeof value !== "string" || value.length > 32768 || !/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  return value.startsWith("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABA");
}

function setProfile(room, player, body) {
  const name = playerName(body.name);
  if (room.players.some(member => member !== player && !member.kicked &&
      lobbyNameKey(member.name) === lobbyNameKey(name))) {
    problem(409, "That username belongs to another seat in this room.");
  }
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
  name = playerName(name);
  if (room.phase === "closed") problem(410, "The host closed the room.");
  const key = lobbyNameKey(name);
  const previous = room.players.find(player => !player.kicked && lobbyNameKey(player.name) === key);
  if (previous && !previous.departed && previous.rejoinUntil === undefined) {
    problem(409, "That username is already in use in this room.");
  }
  if (!previous) requirePhase(room, "lobby");
  if (previous && !previous.departed) return reclaimSeat(room, previous);
  if (room.players.filter(player => !player.departed).length >= maxPlayers) problem(409, "This room is full.");
  if (previous) return reclaimSeat(room, previous);
  const player = {
    id: randomHex(8), token: randomHex(24),
    name, seen: Date.now(), departed: false, score: 0, wins: 0, total: 0, lives: 0
  };
  room.players.push(player);
  touch(room);
  return player;
}

function reclaimSeat(room, player, now = Date.now()) {
  if (player.departed) {
    player.departed = false;
    player.lives = player.departedLives === undefined ? 0 : player.departedLives;
    delete player.departedLives;
    if (room.phase === "race") {
      if (player.hyper && player.lives !== 0) {
        player.hyper.endedAt = null;
        hyperDemon.settle(player, now);
      }
      if (!player.run || player.run.index < room.race.first) {
        player.run = { index: room.race.first, phase: "preparing" };
      }
      if (player.lives !== 0 && player.run.phase === "preparing") openRaceQuestion(room, player, now);
      updateCounterLead(room, now);
    } else if (room.phase === "ranking" && eligible(room, player) &&
        ![...room.round.gallery.values()].includes(player.id)) {
      room.round.gallery.set(randomHex(8), player.id);
    }
  }
  delete player.rejoinUntil;
  player.token = randomHex(24);
  player.seen = now;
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
  return !player.departed && player.lives !== 0 && room.round.participants.includes(player.id) && !room.round.skipped?.has(player.id);
}

function revealWhenReady(room) {
  if (room.phase !== "guessing") return;
  const round = room.round;
  if (room.players.some(player => eligible(room, player) && !round.guesses.has(player.id) && !round.timedOut.has(player.id))) return;
  round.results = room.players.filter(player => round.guesses.has(player.id)).map(player => {
    const guess = round.guesses.get(player.id);
    const turn = round.questions.finalTurn ?? round.questions.history.length + 1;
    const result = room.mode !== "question" && round.answerChoices && hasChoices(room, player)
      ? scoreChoiceGuess(room.mode, round.answer, guess) : scoreOnlineGuess(room.mode, round.answer, guess, turn);
    const lostLife = !player.hyper && result.lose && player.lives > 0 && player.lives !== null;
    hyperDemon.adjust(player, Date.now(), result.points, result.points === 0);
    if (lostLife) player.lives -= 1;
    return { id: player.id, guess, points: result.points, lostLife };
  });
  for (const player of room.players.filter(player => round.timedOut.has(player.id) && !player.departed)) {
    const lostLife = !player.hyper && player.lives > 0 && player.lives !== null;
    if (player.hyper && player.lives !== 0) {
      player.hyper.rounds += 1;
      hyperDemon.adjust(player, Date.now(), 0, true);
    }
    if (lostLife) player.lives -= 1;
    round.results.push({ id: player.id, points: 0, lostLife, timedOut: true });
  }
  for (const id of round.skipped || []) round.results.push({ id, points: 0, skipped: true });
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
  } else if (player.kicked && room.phase === "lobby" && room.number === undefined) {
    room.players = room.players.filter(member => member !== player);
  } else {
    if (player.departed) return;
    hyperDemon.finish(player, Date.now());
    player.departedLives = player.lives;
    player.departed = true;
    player.lives = 0;
    delete player.rejoinUntil;
    if (room.phase === "race") {
      if (!racePlayers(room).length) finishGame(room);
      else {
        pruneRaceClues(room);
        updateCounterLead(room, Date.now());
      }
    } else if (room.mode === "question" && room.phase === "guessing" && room.round.active === player.id) nextQuestionPlayer(room, player.id);
    else if (room.mode === "line" && ["guessing", "line-final"].includes(room.phase)) progressLineRound(room);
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
  const player = room.players.find(member => member.id !== room.host && !member.kicked && member.token === token);
  if (!player) return;
  if (player.departed) {
    if (room.players.filter(member => !member.departed).length >= maxPlayers) problem(409, "This room is full.");
    return reclaimSeat(room, player, now);
  }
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
  const counterActive = room.phase === "race" && room.settings.modifiers?.includes("counterattack");
  const result = {
    phase: room.phase, code: room.code, revision: room.revision, host: room.host, me: player.id,
    mode: room.mode, matchMode: room.matchMode ?? room.mode, settings: room.settings, sequence: room.sequence, number: room.number,
    larpLevel: room.larpLevel ?? defaultLarpLevel,
    finishers: room.phase === "finished" ? room.finishers : undefined,
    serverNow: counterActive || room.settings?.modifiers?.includes("hyper-demon") || (room.mode === "line" && room.round?.line?.animation && room.phase === "guessing") ? Date.now() : undefined,
    players: room.players.map(({ id, name, avatar, score, wins, total, lives, departed, hyper, counter, modeVote }) =>
      ({ id, name, avatar, score, wins, total, lives, departed,
        modeVote: room.phase === "modes" && !departed ? modeVote : undefined,
        hyper: hyper && { ...hyper, history: room.phase === "finished" ? hyper.history : undefined },
        counter: counterActive && !departed && lives !== 0 ? counter : undefined }))
  };
  if (room.phase === "race") return raceSnapshot(room, player, result);
  if (round?.phone && (doodlePhases.includes(room.phase) || room.phase === "finished")) {
    result.doodle = phoneSnapshot(room, player);
    return result;
  }
  if (round?.doodle && doodlePhases.includes(room.phase)) {
    result.doodle = doodleSnapshot(room, player);
    if (room.phase === "reveal") result.last = lastRound(room);
    return result;
  }
  if (round && ["guessing", "line-final", "reveal"].includes(room.phase)) {
    result.clue = round.clue;
    if (room.phase === "guessing" && hasChoices(room, player)) result.answerChoices = round.answerChoices;
    if (round.line) {
      const line = round.line;
      if (line.animation) {
        const solvedIds = [...line.solved.keys()];
        const finalIds = [...line.finalGuesses.keys(), ...line.finalTimedOut];
        result.answered = room.phase === "line-final" ? [...new Set([...solvedIds, ...finalIds])] : solvedIds;
        result.waitingFor = room.players.filter(member => eligible(room, member) && !line.solved.has(member.id) &&
          (room.phase !== "line-final" || (!line.finalGuesses.has(member.id) && !line.finalTimedOut.has(member.id)))).map(member => member.id);
        result.line = {
          animation: true,
          startedAt: line.startedAt,
          totalDurationMs: line.totalDurationMs,
          decayStartMs: line.decayStartMs,
          solved: line.solved.has(player.id),
          solvedPoints: line.solved.get(player.id)?.points,
          solvedPlayers: solvedIds,
          finalUsed: line.finalGuesses.has(player.id) || line.finalTimedOut.has(player.id),
          attempts: line.attempts.get(player.id) || 0,
          wrongGuesses: line.sharedWrongGuesses ?? []
        };
      } else {
        const solvedIds = [...line.solved.keys()];
        const movedIds = [...line.stageMoves.keys()];
        result.answered = [...new Set([...solvedIds, ...movedIds])];
        result.waitingFor = room.players.filter(member => eligible(room, member) && !line.solved.has(member.id) && !line.stageMoves.has(member.id)).map(member => member.id);
        result.line = {
          animation: false,
          stage: line.stage,
          solved: line.solved.has(player.id),
          solvedPoints: line.solved.get(player.id)?.points,
          movedThisStage: line.stageMoves.has(player.id),
          lastStageMove: line.stageMoves.get(player.id)?.type,
          pips: line.history[player.id] ?? [],
          wrongGuesses: line.sharedWrongGuesses ?? [],
          solvedPlayers: solvedIds
        };
      }
    } else {
      result.answered = [...round.guesses.keys(), ...round.timedOut, ...(round.skipped || [])];
      result.waitingFor = room.players.filter(member => eligible(room, member) && !result.answered.includes(member.id)).map(member => member.id);
    }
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
  if (room.mode === phoneMode) return remaining < doodleMinimumPlayers;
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
  const answer = readAnswer(room.mode, body);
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
  if (room.mode === "line") {
    if (!validLineData(body.clue?.line)) problem(400, "Could not prepare the Line clue.");
    const participants = room.players.filter(player => !player.departed && player.lives !== 0).map(player => player.id);
    const animation = Boolean(room.settings.modifiers?.includes("animation"));
    const now = Date.now();
    let line;
    if (animation) {
      const schedule = animationSchedule(body.clue.line);
      const totalDurationMs = Math.round(schedule.totalDuration * 1000);
      const decayStartMs = Math.round(schedule.decayStart * 1000);
      line = {
        animation: true,
        startedAt: now,
        totalDurationMs,
        decayStartMs,
        solved: new Map(),
        attempts: new Map(),
        wrongGuesses: Object.fromEntries(participants.map(id => [id, []])),
        sharedWrongGuesses: [],
        finalGuesses: new Map(),
        finalTimedOut: new Set()
      };
    } else {
      line = {
        animation: false,
        stage: 0,
        stageMoves: new Map(),
        solved: new Map(),
        history: Object.fromEntries(participants.map(id => [id, []])),
        wrongGuesses: Object.fromEntries(participants.map(id => [id, []])),
        sharedWrongGuesses: [],
        stageWrongGuesses: []
      };
    }
    room.round = {
      clue: body.clue, answer, line,
      questions: { used: Object.create(null), history: [] }, questionBank: new Map(), limits: {},
      guesses: new Map(), timedOut: new Set(), participants
    };
    room.phase = "guessing";
    if (!participants.length) finishLineRound(room);
    else if (animation) room.round.deadline = now + line.totalDurationMs;
    else startClock(room);
    return;
  }
  room.round = {
    clue: body.clue, answer, answerChoices: readChoices(room, room.mode, body, answer),
    questions: { used: Object.create(null), history: [] }, questionBank: questions,
    limits: Object.fromEntries([...questions].map(([id, answers]) => [id, answers.length])),
    guesses: new Map(), timedOut: new Set(),
    participants: room.players.filter(player => !player.departed && player.lives !== 0).map(player => player.id)
  };
  room.phase = "guessing";
  startHyperDemon(room);
  if (room.mode === "question" && room.round.participants.length) {
    const order = room.round.participants;
    nextQuestionPlayer(room, order[(room.number - 2 + order.length) % order.length]);
  } else if (room.round.participants.length) startClock(room);
  else revealWhenReady(room);
}

function hasChoices(room, player) {
  return room.settings?.choices?.players.includes(player.id);
}

function matchesChoice(choice, guess) {
  if (Array.isArray(choice)) return sameStats(choice, guess);
  return typeof choice === "object" ? choice.id === guess?.id && choice.speciesId === guess?.speciesId : choice === guess;
}

function readChoices(room, mode, body, answer) {
  if (!room.settings.choices || !choiceModes.has(mode)) return;
  const { answerChoices } = body;
  if (!Array.isArray(answerChoices) || answerChoices.length !== room.settings.choices.count) problem(400, "Invalid answer choices.");
  const options = answerChoices.map(choice => {
    if (!validOnlineGuess(mode, choice)) problem(400, "Invalid answer choice.");
    if (Array.isArray(choice)) return [...choice];
    if (typeof choice !== "object") return typeof choice === "string" ? choice.toLowerCase() : choice;
    if (typeof choice.label !== "string" || !choice.label.trim() || choice.label.length > 120) problem(400, "Invalid Pokémon name choice.");
    return { id: choice.id, speciesId: choice.speciesId, label: choice.label };
  });
  const distinct = new Set(options.map(choice => {
    if (Array.isArray(choice)) return JSON.stringify(choice);
    if (typeof choice !== "object") return choice;
    return speciesGuessModes.has(mode) ? choice.speciesId : choice.id;
  }));
  const correct = mode === "shiny" ? answer.colour.toLowerCase() : mode === "all" ? answer.stats : answer.target?.value ?? answer;
  if (distinct.size !== options.length || !options.some(choice => matchesChoice(choice, correct))) problem(400, "Answer choices must include the answer once.");
  return options;
}

function enforceAnswerChoice(room, player, round, guess) {
  if (round.answerChoices && hasChoices(room, player) && !round.answerChoices.some(choice => matchesChoice(choice, guess))) {
    problem(400, "Select one of the answer choices.");
  }
}

function readAnswer(mode, body) {
  if (!body.clue || typeof body.clue !== "object" || !integer(body.answer?.id) || !integer(body.answer?.speciesId)) {
    problem(400, "Could not prepare this clue.");
  }
  const answer = { id: body.answer.id, speciesId: body.answer.speciesId };
  if (mode === "number" && !validOnlineGuess(mode, answer)) problem(400, "Choose a Pokémon for the Pokédex number.");
  if (typeof body.answer.sprite === "string" && body.answer.sprite.length < 512) answer.sprite = body.answer.sprite;
  if (mode === "all") {
    const stats = body.answer.stats;
    if (!Array.isArray(stats) || stats.length !== 6 || !stats.every(integer)) problem(400, "Could not prepare the stats answer.");
    answer.stats = stats;
  }
  if (["best", "total", "specific", "height", "weight"].includes(mode)) {
    const target = body.answer.target;
    if (!target || ![target.value, target.tolerance].every(Number.isFinite) || target.tolerance <= 0) {
      problem(400, "Invalid numeric clue.");
    }
    answer.target = { value: target.value, tolerance: target.tolerance };
  }
  if (mode === "shiny") {
    const { colour, shiny, marker } = body.answer;
    if (typeof colour !== "string" || !/^#[0-9a-f]{6}$/i.test(colour)) problem(400, "Invalid shiny clue.");
    answer.colour = colour;
    if (typeof shiny === "string" && shiny.length < 512) answer.shiny = shiny;
    if ([marker?.x, marker?.y, marker?.aspect].every(Number.isFinite)) {
      answer.marker = { x: marker.x, y: marker.y, aspect: marker.aspect };
      if (answer.id === 10190 && marker.flip === true) answer.marker.flip = true;
    }
  }
  return answer;
}

const maxGuessLog = 40;
const nameKey = name => name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9\u2640\u2642]/g, "")
  .replace(/\u2640/g, "f").replace(/\u2642/g, "m");

function openDoodle(room, body) {
  if (room.mode === phoneMode) return openPhone(room, body);
  const gartic = room.mode === "gartic";
  const options = body.options;
  if (!Array.isArray(options) || options.length !== (gartic ? doodleChoiceCount : 1) ||
      !options.every(name => typeof name === "string" && name.length <= 80 && nameKey(name)) ||
      new Set(options.map(nameKey)).size !== options.length ||
      (gartic ? !Array.isArray(body.pokemonIds) || body.pokemonIds.length !== options.length ||
        !body.pokemonIds.every(id => integer(id) && id > 0) : !integer(body.pokemonId) || body.pokemonId < 1)) {
    problem(400, "Could not prepare the drawing prompts.");
  }
  const participants = room.players.filter(player => !player.departed && player.lives !== 0).map(player => player.id);
  if (participants.length < doodleMinimumPlayers) return room.matchMode === "marathon" ? prepareRound(room) : finishGame(room);
  const drawer = gartic ? participants[Math.floor(Math.random() * participants.length)] : undefined;
  const referencePlayers = (gartic ? [drawer] : participants).filter(id =>
    room.settings.showReference === true || room.settings.referencePlayers?.includes(id));
  room.round = { doodle: true, participants, drawer, options, prompt: gartic ? undefined : options[0],
    pokemonId: gartic ? undefined : body.pokemonId, referencePlayers,
    drawings: new Map(), ready: new Set(), ballots: new Map(), results: [] };
  if (gartic) {
    room.round.pokemonIds = body.pokemonIds;
    room.round.attempts = new Map();
    room.round.finalAttempts = new Set();
  }
  room.phase = gartic ? "picking" : "countdown";
  startHyperDemon(room);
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
  const showReference = canSeePreview && eligible(room, player) && hasDrawReference(round, player.id);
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
    const placements = new Map(round.results.map(result => [result.id, result]));
    const rank = id => placements.get(id)?.rank ?? Infinity;
    gallery.sort(([, a], [, b]) => rank(a) - rank(b) || (placements.get(b)?.points ?? -1) - (placements.get(a)?.points ?? -1));
  } else if (eligibleIds?.has(player.id)) {
    const ownIndex = gallery.findIndex(([, id]) => id === player.id);
    if (ownIndex !== -1) gallery.push(gallery.splice(ownIndex, 1)[0]);
  }
  return {
    drawer: round.drawer, participants: room.settings.modifiers?.includes("hyper-demon")
      ? doodleMembers(room).map(member => member.id) : round.participants, secondsLeft: secondsLeft(round),
    skipped: round.skipped?.has(player.id), canSkip: canSkipRound(room, player),
    options: isDrawer && room.phase === "picking" ? round.options : undefined,
    prompt: (!gartic && room.phase !== "countdown") || isDrawer || reveal ? round.prompt : undefined,
    ready: [...round.ready], voted: [...round.ballots.keys()],
    waitingFor, ownStrokes: room.phase === "drawing" ? round.drawings.get(player.id) : undefined,
    pokemonId: reveal || showGallery || (canSeePreview && room.phase === "preview") ||
      (showReference && room.phase === "drawing") ? round.pokemonId : undefined,
    showReference,
    previewSpriteId: canSeePreview && room.phase === "countdown" ? round.pokemonId : undefined,
    gallery: showGallery ? gallery.map(([drawing]) => drawing) : undefined,
    drawingAuthors: showGallery && reveal ? Object.fromEntries(gallery) : undefined,
    ownDrawing: gallery.find(([, id]) => id === player.id)?.[0],
    drawings: showGallery ? Object.fromEntries(gallery.map(([drawing, id]) => [drawing, round.drawings.get(id) || []]))
      : gartic && room.phase !== "picking" ? Object.fromEntries(round.drawings) : undefined,
    attempts: round.attempts?.get(player.id) || 0,
    guessLog: gartic ? (round.guessLog ?? []).map(({ text, ...entry }) =>
      ({ ...entry, text: entry.correct && !reveal ? undefined : text })) : undefined,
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
  const drawers = doodleMembers(room).filter(member => !room.round.drawer || member.id === room.round.drawer);
  const needsPreview = drawers.some(member => !hasDrawReference(room.round, member.id));
  room.phase = room.phase === "countdown" && needsPreview ? "preview" : "drawing";
  startClock(room, room.phase === "preview" ? 5 : room.settings.turnSeconds);
}

function hasDrawReference(round, id) {
  return round.referencePlayers?.includes(id) ?? round.showReference === true;
}

function openPhone(room, body) {
  const { offers } = body;
  const participants = room.players.filter(player => !player.departed).map(player => player.id);
  if (participants.length < doodleMinimumPlayers) return finishGame(room);
  if (!offers || !participants.every(id => Array.isArray(offers[id]) && offers[id].length === doodleChoiceCount)) {
    problem(400, "Could not prepare everyone's Pokémon choices.");
  }
  const options = participants.flatMap(id => offers[id]);
  if (!options.every(option => integer(option?.id) && option.id > 0 &&
      typeof option.name === "string" && option.name.length <= 80 && nameKey(option.name)) ||
      new Set(options.map(option => option.id)).size !== options.length ||
      new Set(options.map(option => nameKey(option.name))).size !== options.length) {
    problem(400, "Each player needs different Pokémon choices.");
  }
  const chains = Object.fromEntries(participants.map(id => [id, []]));
  room.round = { doodle: true, participants, drawings: new Map(),
    phone: { step: 0, lastStep: Math.max(3, participants.length - 1), finalGuess: true, offers, chains, ready: new Set() } };
  room.phase = "picking";
  startClock(room, Math.min(15, room.settings.turnSeconds));
}

function phoneChainOwner({ round, phase }, id) {
  const { participants, phone } = round;
  const count = participants.length;
  const index = participants.indexOf(id);
  const offset = phone.step % count;
  // In a short or restored round, the final pass can wrap back to the original picker.
  const pass = phase === "phone-guess" && offset === 0 ? Math.min(count - 1, Math.max(2, count - 2)) : offset;
  return participants[(index - pass + count) % count];
}

function phoneSnapshot(room, player) {
  const { round, phase } = room;
  const { step, lastStep, ready, chains, offers } = round.phone;
  const reveal = phase === "reveal" || phase === "finished";
  const participating = eligible(room, player);
  const owner = participating ? phoneChainOwner(room, player.id) : undefined;
  const chain = chains[owner];
  const previous = chain?.[step - 1];
  // For three players the final guesser already wrote the last description.
  const clue = phase === "phone-guess" && previous?.author === player.id ? chain[step - 2] : previous;
  const receivingDrawing = phase === "describing" || phase === "phone-guess";
  const drawingId = receivingDrawing ? clue?.drawing : undefined;
  const drawings = reveal ? Object.fromEntries(round.drawings)
    : drawingId ? { [drawingId]: round.drawings.get(drawingId) || [] } : undefined;
  return {
    phone: { step, lastStep, chains: reveal ? chains : undefined, drawing: drawingId },
    participants: round.participants, secondsLeft: secondsLeft(round), ready: [...ready],
    waitingFor: reveal ? [] : doodleMembers(room).filter(member => !ready.has(member.id)).map(member => member.id),
    options: phase === "picking" && participating ? offers[player.id].map(option => option.name) : undefined,
    prompt: phase === "drawing" || phase === "phone-guess" ? clue?.text : undefined,
    pokemonId: phase === "drawing" && participating && step === 1 ? previous?.pokemonId : undefined,
    showReference: phase === "drawing" && participating && step === 1,
    ownStrokes: phase === "drawing" && participating ? round.drawings.get(`${step}:${owner}`) : undefined,
    drawings
  };
}

function recordPhoneEntry(room, id, value) {
  const { round } = room;
  const { step, offers, chains, ready } = round.phone;
  const owner = phoneChainOwner(room, id);
  const entry = { author: id };
  if (room.phase === "picking") {
    const choice = offers[id][value ?? 0];
    entry.text = choice.name;
    entry.pokemonId = choice.id;
  } else if (room.phase === "drawing") entry.drawing = `${step}:${owner}`;
  else {
    entry.text = value;
    if (room.phase === "phone-guess") {
      entry.guess = true;
      if (value !== undefined) entry.correct = nameKey(value) === nameKey(chains[owner][0].text);
    }
  }
  chains[owner][step] = entry;
  ready.add(id);
}

function phoneProgress(room, expired = false) {
  const { round } = room;
  const phone = round.phone;
  if (!expired && doodleMembers(room).some(member => !phone.ready.has(member.id))) return;
  for (const id of round.participants) {
    if (!phone.ready.has(id)) recordPhoneEntry(room, id);
  }
  if (room.phase === "phone-guess") {
    delete round.deadline;
    room.phase = "reveal";
    if (lastRound(room)) finishGame(room);
    return;
  }
  if (!phone.finalGuess) {
    // Keep the turns in progress when restoring an older room, then add the guess.
    phone.lastStep += 1;
    phone.finalGuess = true;
  }
  phone.step += 1;
  phone.ready.clear();
  room.phase = phone.step === phone.lastStep ? "phone-guess" : phone.step % 2 ? "drawing" : "describing";
  startClock(room);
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
    const rank = hasVotes ? tally.indexOf(total) + 1 : null;
    const last = hasVotes && total === tally.at(-1) && total !== tally[0];
    const points = hasVotes && !last ? placementPoints[rank - 1] : 0;
    const lostLife = last && !player.hyper && player.lives !== null;
    if (lostLife) player.lives -= 1;
    hyperDemon.adjust(player, Date.now(), points, points === 0);
    if (player.hyper) player.hyper.rounds += 1;
    return { id: player.id, rank, points, lostLife };
  });
  for (const id of round.skipped || []) round.results.push({ id, points: 0, skipped: true });
  delete round.deadline;
  room.phase = "reveal";
}

function awardGartic(room, guesser, deduction) {
  const round = room.round;
  if (!round.results.length) {
    const drawer = room.players.find(player => player.id === round.drawer);
    if (!drawer.hyper || eligible(room, drawer)) {
      hyperDemon.adjust(drawer, Date.now(), round.basePoints);
      round.results.push({ id: drawer.id, points: round.basePoints });
    }
  }
  const points = Math.max(garticMinimumPoints, Math.round(round.basePoints * (100 - deduction) / 100));
  hyperDemon.adjust(guesser, Date.now(), points);
  round.results.push({ id: guesser.id, points, deduction });
}

function startGarticFinalGuess(room) {
  room.round.basePoints ??= 50;
  room.phase = "final-guess";
  startClock(room, room.settings.turnSeconds / 2);
  doodleProgress(room);
}

function finishGartic(room) {
  const round = room.round;
  for (const player of room.players) {
    if (!player.hyper || player.departed || !round.participants.includes(player.id) || round.skipped?.has(player.id)) continue;
    const scored = round.results.some(result => result.id === player.id);
    if (player.lives === 0 && !scored) continue;
    player.hyper.rounds += 1;
    if (!scored && !round.attempts.get(player.id)) hyperDemon.adjust(player, Date.now(), 0, true);
  }
  for (const id of round.skipped || []) round.results.push({ id, points: 0, skipped: true });
  round.prompt ??= round.options[0];
  round.pokemonId ??= round.pokemonIds[0];
  delete round.deadline;
  room.phase = "reveal";
}

function doodleProgress(room, expired = false) {
  const round = room.round;
  if (!round?.doodle || !doodlePhases.includes(room.phase) || room.phase === "reveal") return;
  if (round.phone) return phoneProgress(room, expired);
  const members = doodleMembers(room);
  const minimum = doodleMinimumPlayers;
  if (room.mode === "gartic") {
    const drawerPresent = members.some(player => player.id === round.drawer);
    if (room.phase === "final-guess") {
      if (expired || members.every(player => player.id === round.drawer || round.finalAttempts.has(player.id) ||
        round.results.some(result => result.id === player.id))) finishGartic(room);
    } else if (!drawerPresent || members.length < minimum || expired) {
      if (room.phase === "drawing") startGarticFinalGuess(room);
      else if (!drawerPresent || members.length < minimum) finishGartic(room);
      else if (room.phase === "picking") pickDoodle(room, 0);
      else advanceDoodlePreview(room);
    }
  } else if (["countdown", "preview"].includes(room.phase) && expired && members.length >= minimum) {
    advanceDoodlePreview(room);
  } else if ((room.phase !== "ranking" && members.length < minimum) ||
      (room.phase === "drawing" && (expired || members.every(player => round.ready.has(player.id))))) {
    const shuffled = members.map(player => player.id);
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    round.gallery = new Map(shuffled.map(id => [randomHex(8), id]));
    if (members.length < minimum) rankDoodles(room);
    else {
      room.phase = "ranking";
      startClock(room, Math.min(room.settings.turnSeconds || maxDoodleVoteSeconds, maxDoodleVoteSeconds));
    }
  } else if (room.phase === "ranking" && (expired || members.length < minimum || members.every(player => round.ballots.has(player.id)))) {
    rankDoodles(room);
  }
}

function validStroke(stroke) {
  if (!Array.isArray(stroke) || stroke.length !== 6) return false;
  const [colour, size, x, y, xx, yy] = stroke;
  const validColour = (colour === null && size > 0) || (integer(colour) && colour < inkColours.length) ||
    (typeof colour === "string" && /^#[0-9a-f]{6}$/i.test(colour));
  return validColour && integer(size) && size <= 40 && (size > 0 || (x === xx && y === yy)) &&
    [x, y, xx, yy].every(value => integer(value) && value <= 1000);
}

function updateDrawing(round, key, { undoTo, strokes }) {
  const saved = round.drawings.get(key) || [];
  if (undoTo !== undefined) {
    if (strokes !== undefined || !integer(undoTo) || undoTo > saved.length) problem(400, "Invalid undo position.");
    saved.length = undoTo;
  } else if (strokes === null) round.drawings.delete(key);
  else {
    if (!Array.isArray(strokes) || strokes.length < 1 || strokes.length > 64 || !strokes.every(validStroke)) {
      problem(400, "Invalid drawing update.");
    }
    saved.push(...strokes);
    round.drawings.set(key, saved);
  }
}

function phoneAction(room, player, body) {
  const { round } = room;
  const { step, ready, offers } = round.phone;
  if (body.step !== step || ready.has(player.id)) problem(409, "This Gartic Phone turn is locked.");
  let value;
  switch (body.action) {
    case "pick-doodle":
      requirePhase(room, "picking");
      if (!integer(body.choice) || !offers[player.id][body.choice]) problem(400, "Choose one of your Pokémon prompts.");
      value = body.choice;
      break;
    case "ink":
      requirePhase(room, "drawing");
      updateDrawing(round, `${step}:${phoneChainOwner(room, player.id)}`, body);
      return;
    case "ready-doodle":
      requirePhase(room, "drawing");
      break;
    case "describe-phone":
      requirePhase(room, "describing");
      value = typeof body.description === "string" ? body.description.trim() : "";
      if (!value || value.length > maxPhoneDescription) problem(400, "Enter a description of up to 240 characters.");
      break;
    case "guess-phone":
      requirePhase(room, "phone-guess");
      value = typeof body.guess === "string" ? body.guess.trim() : "";
      if (!value || value.length > 80 || !nameKey(value)) problem(400, "Enter a Pokémon name.");
      break;
    default:
      problem(409, "That action is unavailable in Gartic Phone.");
  }
  recordPhoneEntry(room, player.id, value);
  phoneProgress(room);
}

function doodleAction(room, player, body) {
  const round = room.round;
  if (!round?.doodle || body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This drawing turn is no longer available.");
  if (round.phone) return phoneAction(room, player, body);
  const gartic = room.mode === "gartic";
  const drawer = player.id === round.drawer;
  switch (body.action) {
    case "pick-doodle":
      requirePhase(room, "picking");
      if (!drawer || !integer(body.choice) || !round.options[body.choice]) problem(400, "Choose one of your Pokémon prompts.");
      pickDoodle(room, body.choice);
      break;
    case "ink":
      requirePhase(room, "drawing");
      if ((gartic && !drawer) || round.ready.has(player.id)) problem(409, "Drawing is locked.");
      updateDrawing(round, player.id, body);
      break;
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
      const log = round.guessLog ??= [];
      log.push({ number: (log.at(-1)?.number ?? 0) + 1, player: player.id, text: body.guess.trim(), correct });
      if (log.length > maxGuessLog) log.shift();
      if (correct) {
        if (!final) round.basePoints = room.settings.turnSeconds ? 50 + Math.round(100 * Math.min(1, secondsLeft(round) / room.settings.turnSeconds)) : 150;
        awardGartic(room, player, final ? 60 : Math.min(40, Math.max(0, attempts - 2) * 10));
        if (!final) {
          round.firstGuesser = player.id;
          startGarticFinalGuess(room);
        }
      }
      if (!correct && player.hyper) hyperDemon.adjust(player, Date.now(), 0, true);
      if (final || correct || player.hyper) doodleProgress(room);
      touch(room);
      return { correct, attempts };
    }
  }
  doodleProgress(room);
  return true;
}

function startHyperDemon(room) {
  const now = Date.now();
  for (const player of room.players) {
    if (player.hyper && !player.departed) hyperDemon.start(player.hyper, now);
  }
}

function racePlayers(room) {
  return room.players.filter(player => !player.departed && player.lives !== 0);
}

function raceClueRequest(room) {
  const { first, clues, mode } = room.race;
  const index = first + clues.length;
  // Keep one question ready ahead of the leader, with the same deck for every player.
  return racePlayers(room).some(player => player.run.index + 1 >= index) ? { index, mode } : undefined;
}

function pruneRaceClues(room) {
  const race = room.race;
  const first = Math.min(...racePlayers(room).map(player => player.run.index));
  if (!Number.isFinite(first)) return;
  race.clues.splice(0, first - race.first);
  race.first = first;
}

function raceSequence(room, player) {
  return `${room.sequence}:${player.id}:${player.run.index}`;
}

function raceSnapshot(room, viewer, state) {
  const spectating = viewer.lives === 0;
  const survivors = racePlayers(room);
  const player = spectating ? survivors.find(candidate => candidate.id === viewer.run?.watching) ?? survivors[0] : viewer;
  const run = player.run;
  const question = room.race.clues[run.index - room.race.first];
  return {
    ...state,
    phase: run.phase,
    mode: question?.mode ?? room.race.mode,
    number: run.index + 1,
    sequence: raceSequence(room, player),
    clue: question?.clue,
    answerChoices: !spectating && run.phase === "guessing" && hasChoices(room, viewer) ? question?.answerChoices : undefined,
    answer: run.phase === "reveal" ? question.answer : undefined,
    results: run.phase === "reveal" ? [run.result] : undefined,
    answered: run.phase === "reveal" ? [player.id] : [],
    waitingFor: [],
    secondsLeft: run.phase === "guessing" ? secondsLeft(run) : undefined,
    race: {
      id: room.sequence,
      matchSecondsLeft: secondsLeft(room.race),
      viewing: player.id,
      spectating,
      request: viewer.id === room.host ? raceClueRequest(room) : undefined
    }
  };
}

function openRaceQuestion(room, player, now) {
  const run = player.run;
  if (!room.race.clues[run.index - room.race.first]) return;
  run.phase = "guessing";
  run.deadline = room.race.duration === undefined && room.settings.turnSeconds > 0
    ? now + room.settings.turnSeconds * 1000 : undefined;
  if (player.hyper) hyperDemon.start(player.hyper, now);
}

function scoreCounterAnswer(room, player, result, now) {
  const { points, timedOut } = result;
  const counter = player.counter;
  if (!counter) return points;
  const paralyzed = now < counter.paralyzedUntil;
  if (points >= counterThreshold) {
    counter.streak += 1;
    const incoming = counter.incoming;
    if (incoming) {
      incoming.remaining -= 1;
      if (incoming.remaining === 0) {
        counter.incoming = undefined;
        counter.immuneUntil = now + counterImmunityTime;
      } else {
        incoming.deadline += counterBlockTimeBonus;
      }
    }
  } else {
    const streak = counter.streak;
    counter.streak = 0;
    if (!timedOut && streak >= counter.requiredStreak &&
        !counter.incoming && !paralyzed && now >= counter.cooldownUntil) {
      sendCounterAttack(room, player, streak, now);
    }
  }
  return paralyzed ? points / 2 : points;
}

function counterTarget(players, attacker, now) {
  let target;
  let highestScore = -Infinity;
  for (const rival of players) {
    const counter = rival.counter;
    if (rival.id === attacker.id || rival.departed || rival.lives === 0 || !counter || now < counter.immuneUntil || now < counter.paralyzedUntil ||
        now < counter.incoming?.stackAfter || counter.incoming?.total >= counterMaxStack) continue;
    const score = rival.hyper ? hyperDemon.balance(rival.hyper, now) : rival.score;
    if (score > highestScore) {
      highestScore = score;
      target = rival;
    }
  }
  return target;
}

function sendCounterAttack(room, player, streak, now) {
  const target = counterTarget(room.players, player, now);
  if (!target) return;
  const counter = player.counter;
  const extra = Math.min(counterMaxExtraAnswers, Math.floor((streak - counter.requiredStreak) /
    (hasChoices(room, player) ? 2 : 1)));
  const required = 1 + extra;
  const incoming = target.counter.incoming;
  if (incoming) {
    const added = Math.min(required, counterMaxStack - incoming.total);
    incoming.from = player.id;
    incoming.total += added;
    incoming.remaining += added;
    incoming.deadline += counterExtraTime * added;
    incoming.stackAfter = now + counterStackGrace;
  } else {
    target.counter.incoming = {
      from: player.id, total: required, remaining: required, deadline: now + counterResponseTime + counterExtraTime * extra,
      stackAfter: now + counterStackGrace
    };
  }
  counter.cooldownUntil = now + counterCooldown;
  counter.lastTarget = target.id;
  counter.lastAttackAt = now;
}

function tickCounter(player, now) {
  const counter = player.counter;
  if (!counter) return false;
  let changed = false;
  if (counter.incoming && now >= counter.incoming.deadline) {
    const endedAt = counter.incoming.deadline;
    counter.paralyzedUntil = endedAt + counterParalysisBaseTime + counterParalysisPerAnswer * counter.incoming.remaining;
    counter.immuneUntil = Math.max(endedAt + counterImmunityTime, counter.paralyzedUntil + counterRecoveryTime);
    counter.incoming = undefined;
    counter.streak = 0;
    changed = true;
  }
  if (counter.paralyzedUntil && now >= counter.paralyzedUntil) {
    counter.paralyzedUntil = 0;
    changed = true;
  }
  return changed;
}

function counterLeadDeadline(lead, counter) {
  if (!lead || lead.attacked || !counter) return Infinity;
  return Math.max(lead.since + counterLeadTime, counter.incoming?.deadline ?? 0, counter.immuneUntil, counter.paralyzedUntil);
}

function updateCounterLead(room, now) {
  if (!room.settings.modifiers?.includes("counterattack")) return false;
  const contenders = racePlayers(room).map(player => ({ player,
    score: player.hyper ? hyperDemon.balance(player.hyper, now) : player.score }));
  contenders.sort((a, b) => b.score - a.score);
  const [first, second] = contenders;
  if (!second || first.score - second.score <= 1e-6) {
    delete room.race.counterLead;
    return false;
  }

  const { player } = first;
  const counter = player.counter;
  const lead = room.race.counterLead;
  if (lead?.id !== player.id) {
    room.race.counterLead = { id: player.id, since: now };
    return false;
  }
  if (now < counterLeadDeadline(lead, counter) || counter.incoming) return false;
  counter.incoming = { from: null, total: 1, remaining: 1, deadline: now + counterResponseTime,
    stackAfter: now + counterStackGrace };
  lead.attacked = true;
  return true;
}

function completeRaceQuestion(room, player, result, now) {
  const { run } = player;
  const points = scoreCounterAnswer(room, player, result, now);
  run.phase = "reveal";
  run.deadline = undefined;
  run.result = { id: player.id, ...result, points, paralyzed: points < result.points || undefined };
  if (player.hyper && !result.skipped) player.hyper.rounds += 1;
  hyperDemon.adjust(player, now, points, result.points === 0);
  if (player.counter && !player.hyper) player.score = Math.round(player.score * 10) / 10;
}

function raceAction(room, player, body, now) {
  const { run } = player;
  if (body.action === "race-clue") {
    const request = raceClueRequest(room);
    if (!request || body.sequence !== room.sequence || body.index !== request.index) problem(409, "This clue is no longer needed.");
    const answer = readAnswer(request.mode, body);
    room.race.clues.push({ mode: request.mode, clue: body.clue, answer, answerChoices: readChoices(room, request.mode, body, answer) });
    if (room.race.duration !== undefined) room.race.deadline ??= now + room.race.duration;
    room.race.mode = pickMarathonMode(room.settings.marathonWeights, 1);
    for (const runner of racePlayers(room)) {
      if (runner.run.phase === "preparing") openRaceQuestion(room, runner, now);
    }
  } else if (body.action === "spectate") {
    if (player.lives !== 0 || !racePlayers(room).some(candidate => candidate.id === body.playerId)) problem(409, "Choose a surviving player to watch.");
    run.watching = body.playerId;
  } else {
    if (player.departed || player.lives === 0 || body.sequence !== raceSequence(room, player)) problem(409, "This question is no longer current.");
    if (body.action === "next") {
      if (run.phase !== "reveal") problem(409, "Finish the current question first.");
      player.run = { index: run.index + 1, phase: "preparing" };
      openRaceQuestion(room, player, now);
      pruneRaceClues(room);
    } else {
      if (run.phase !== "guessing") problem(409, "This question is not open for guesses.");
      if (body.action === "skip") completeRaceQuestion(room, player, { points: 0, skipped: true }, now);
      else {
        const question = room.race.clues[run.index - room.race.first];
        const { mode, answer } = question;
        if (!validOnlineGuess(mode, body.guess)) problem(400, "Enter a valid guess.");
        enforceAnswerChoice(room, player, question, body.guess);
        const { points } = question.answerChoices && hasChoices(room, player)
          ? scoreChoiceGuess(mode, answer, body.guess, true) : scoreOnlineGuess(mode, answer, body.guess);
        completeRaceQuestion(room, player, { guess: body.guess, points }, now);
      }
    }
  }
  updateCounterLead(room, now);
  touch(room);
}

function tickRace(room, now) {
  if (room.race.deadline !== undefined && now >= room.race.deadline) {
    finishGame(room, room.race.deadline);
    touch(room);
    return true;
  }
  let changed = false;
  let eliminated = false;
  for (const player of racePlayers(room)) {
    if (tickCounter(player, now)) changed = true;
    const { deadline } = player.run;
    if (deadline !== undefined && now >= deadline && !hyperDemon.settle(player, deadline)) {
      completeRaceQuestion(room, player, { points: 0, timedOut: true }, deadline);
      changed = true;
    }
    if (player.lives === 0 || hyperDemon.settle(player, now)) eliminated = true;
  }
  if (eliminated) {
    if (!racePlayers(room).length) finishGame(room, now);
    else pruneRaceClues(room);
  }
  if (room.phase === "race" && updateCounterLead(room, now)) changed = true;
  if (changed || eliminated) touch(room);
  return changed || eliminated;
}

function nextDeadline(room, now = Date.now()) {
  if (room.phase === "race") {
    const players = racePlayers(room);
    const lead = room.race.counterLead;
    const leader = players.find(player => player.id === lead?.id);
    // Hyper Demon's score drain can change the lead between answers.
    const leadCheck = players.length > 1 && room.settings.modifiers?.includes("counterattack") &&
      players.some(player => player.hyper) ? now + counterLeadCheckInterval : Infinity;
    return Math.min(room.race.deadline ?? Infinity, counterLeadDeadline(lead, leader?.counter), leadCheck,
      ...players.flatMap(player => [player.run.deadline ?? Infinity, player.hyper ? hyperDemon.deadline(player.hyper) : Infinity,
        player.counter?.incoming?.deadline ?? Infinity, player.counter?.paralyzedUntil || Infinity]));
  }
  return Math.min(room.round?.deadline ?? Infinity, ...room.players
    .filter(player => player.hyper && !player.departed && player.lives !== 0)
    .map(player => hyperDemon.deadline(player.hyper)));
}

function canSkipRound(room, player) {
  const round = room.round;
  if (!player.hyper || !round || !eligible(room, player)) return false;
  if (!round.doodle) return room.phase === "guessing" && !round.guesses.has(player.id) && !round.timedOut.has(player.id);
  if (room.phase === "reveal") return false;
  return !round.ballots.has(player.id) && !round.finalAttempts?.has(player.id) && !round.results.some(result => result.id === player.id);
}

function finishLineRound(room) {
  const round = room.round;
  const line = round.line;
  round.results = room.players
    .filter(player => !player.departed && round.participants.includes(player.id))
    .map(player => {
      const solved = line.solved.get(player.id);
      if (solved) {
        player.score += solved.points;
        return {
          id: player.id,
          guess: solved.guess,
          points: solved.points,
          lostLife: false,
          stage: solved.stage,
          finalGuess: solved.finalGuess || undefined,
          elapsedMs: solved.elapsedMs
        };
      }
      const lostLife = player.lives > 0 && player.lives !== null;
      if (lostLife) player.lives -= 1;
      const finalEntry = line.finalGuesses?.get(player.id);
      const timedOut = Boolean(line.finalTimedOut?.has(player.id)) || (!line.animation && line.stageMoves.get(player.id)?.type === "timeout");
      const skipped = !line.animation && line.stageMoves.get(player.id)?.type === "skip";
      const lastWrong = line.wrongGuesses[player.id]?.at(-1);
      return {
        id: player.id,
        guess: finalEntry?.guess ?? lastWrong,
        points: 0,
        lostLife,
        timedOut: timedOut || undefined,
        skipped: skipped || undefined
      };
    });
  delete round.deadline;
  room.phase = "reveal";
}

function progressLineRound(room, expired = false) {
  const round = room.round;
  const line = round?.line;
  if (!line || !["guessing", "line-final"].includes(room.phase)) return;
  const unsolved = room.players.filter(player => eligible(room, player) && !line.solved.has(player.id));
  if (line.animation) {
    if (room.phase === "guessing") {
      if (!unsolved.length) {
        finishLineRound(room);
      } else if (expired) {
        room.phase = "line-final";
        startClock(room);
      }
    } else if (room.phase === "line-final") {
      if (expired) {
        for (const player of unsolved) {
          if (!line.finalGuesses.has(player.id)) line.finalTimedOut.add(player.id);
        }
      }
      if (expired || unsolved.every(player => line.finalGuesses.has(player.id) || line.finalTimedOut.has(player.id))) {
        finishLineRound(room);
      }
    }
    return;
  }
  if (expired) {
    for (const player of unsolved) {
      if (!line.stageMoves.has(player.id)) {
        line.stageMoves.set(player.id, { type: "timeout" });
        (line.history[player.id] ??= [])[line.stage] = "timeout";
      }
    }
  }
  if (unsolved.some(player => !line.stageMoves.has(player.id))) return;
  if (line.stageWrongGuesses?.length) {
    line.sharedWrongGuesses.push(...line.stageWrongGuesses);
    line.stageWrongGuesses = [];
  }
  if (!unsolved.length || line.stage >= 4) {
    finishLineRound(room);
  } else {
    line.stage += 1;
    line.stageMoves.clear();
    startClock(room);
  }
}

function tick(room, now = Date.now()) {
  if (room.phase === "closed" || room.phase === "finished") return false;
  if (room.phase === "race") return tickRace(room, now);
  let eliminated = false;
  for (const player of room.players) {
    if (!player.departed && hyperDemon.settle(player, now)) eliminated = true;
  }
  if (eliminated) {
    if (!room.players.some(player => player.lives !== 0 && !player.departed)) finishGame(room, now);
    else if (room.round?.doodle) doodleProgress(room);
    else if (room.round?.line) progressLineRound(room);
    else revealWhenReady(room);
    touch(room);
  }
  const round = room.round;
  if (!round || round.deadline === undefined || now < round.deadline) return eliminated;
  if (round.doodle) doodleProgress(room, true);
  else if (round.line) progressLineRound(room, true);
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

function finishGame(room, now = Date.now()) {
  const members = room.players.filter(member => !member.departed);
  room.finishers = members.map(member => member.id);
  if (room.matchMode === phoneMode) {
    if (room.round?.phone && !["picking", "reveal"].includes(room.phase)) {
      // Keep the current turn's work in the album if the host ends the game early.
      for (const id of room.round.participants) {
        if (!room.round.phone.ready.has(id)) recordPhoneEntry(room, id);
      }
    }
    if (room.round?.phone) delete room.round.deadline;
    room.phase = "finished";
    return;
  }
  members.forEach(member => hyperDemon.finish(member, now));
  const best = members.slice().sort(hyperDemon.compareResults)[0];
  members.forEach(member => {
    member.total += member.score;
    if (hyperDemon.compareResults(member, best) === 0) member.wins += 1;
  });
  room.round = undefined;
  room.race = undefined;
  room.phase = "finished";
}

function requireMode(room, mode) {
  if (!modes.has(mode)) problem(400, "Select an available game mode.");
  if (doodleModes.has(mode) && room.players.filter(member => !member.departed).length < doodleMinimumPlayers) problem(400, "Doodle needs at least two players.");
}

function marathonWeight(weights, mode) {
  if (mode === "best" && !Object.hasOwn(weights ?? {}, mode)) return weights?.specific;
  return weights?.[mode];
}

function marathonOptions(weights, players) {
  if (!players) return [];
  return Object.keys(marathonModes).map(mode => [mode, marathonWeight(weights, mode)])
    .filter(([mode, weight]) => weight > 0 && (players >= doodleMinimumPlayers || !doodleModes.has(mode)));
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
  const survival = room.settings.modifiers?.includes("hyper-demon");
  const spam = room.settings.modifiers?.includes("spam");
  const individual = survival || spam;
  const counterattack = individual && room.settings.modifiers?.includes("counterattack");
  const mode = room.matchMode ?? room.mode;
  room.players.forEach(member => {
    delete member.departedLives;
    member.hyper = survival && !member.departed ? hyperDemon.create() : undefined;
    member.run = individual && !member.departed ? { index: 0, phase: "preparing" } : undefined;
    member.counter = counterattack && !member.departed
      ? { streak: 0, requiredStreak: hasChoices(room, member) ? counterChoiceStreak : counterStreak,
        immuneUntil: 0, paralyzedUntil: 0, cooldownUntil: 0 } : undefined;
    member.score = member.hyper?.balance ?? 0;
    member.lives = member.departed ? 0 : survival ? 1 : spam || mode === "gartic" || mode === phoneMode ? null : room.settings.lives || null;
  });
  room.round = undefined;
  room.number = 1;
  if (individual) {
    const mode = pickMarathonMode(room.settings.marathonWeights, 1);
    if (!mode) return finishGame(room);
    room.race = { first: 0, clues: [], mode, duration: spam ? Math.round(room.settings.spamMinutes * 60_000) : undefined };
    room.sequence += 1;
    room.phase = "race";
    return;
  }
  prepareRound(room);
}

function act(room, player, body) {
  const now = Date.now();
  tick(room, now);
  if ((["lock", "larp-level", "lobby", "modes", "setup", "mode", "clue", "race-clue", "again", "end", "kick"].includes(body.action) ||
      (body.action === "next" && room.phase !== "race")) && player.id !== room.host) {
    problem(403, "Only the host can do that.");
  }
  if (room.phase === "race" && ["race-clue", "guess", "skip", "next", "spectate"].includes(body.action)) return raceAction(room, player, body, now);
  switch (body.action) {
    case "name":
      requirePhase(room, "lobby");
      setProfile(room, player, body);
      break;
    case "larp-level":
      requirePhase(room, "lobby");
      if (!validLarpLevel(body.level)) problem(400, "Choose a Larp-o-meter level.");
      room.larpLevel = body.level;
      break;
    case "lock":
      requirePhase(room, "lobby");
      if (body.larpLevel !== undefined && !validLarpLevel(body.larpLevel)) problem(400, "Choose a Larp-o-meter level.");
      setProfile(room, player, body);
      if (body.larpLevel !== undefined) room.larpLevel = body.larpLevel;
      for (const member of room.players) delete member.modeVote;
      room.phase = "modes";
      break;
    case "lobby":
      requirePhase(room, "modes");
      room.phase = "lobby";
      break;
    case "modes":
      requirePhase(room, "setup", "finished");
      if (room.phase === "finished") {
        for (const member of room.players) delete member.modeVote;
      }
      room.phase = "modes";
      break;
    case "mode-vote": {
      requirePhase(room, "modes");
      if (player.id === room.host || player.departed) problem(403, "Only guests in the room can vote.");
      const { mode } = body;
      if (!votableModes.has(mode)) problem(400, "Vote for a mode from the main mode grid.");
      if (mode === "doodle") requireMode(room, "draw-battle");
      player.modeVote = player.modeVote === mode ? undefined : mode;
      break;
    }
    case "setup": {
      requirePhase(room, "setup");
      requireMode(room, room.mode);
      const modifiers = body.modifiers ?? [];
      const allowed = room.mode === "marathon" ? ["hyper-demon", "spam", "counterattack", "multiple-choice"]
        : room.mode === "line" ? ["animation"]
        : choiceModes.has(room.mode) ? ["multiple-choice"] : [];
      if (!Array.isArray(modifiers) || modifiers.some(modifier => !allowed.includes(modifier))) problem(400, "Choose available modifiers.");
      const spam = modifiers.includes("spam");
      const survival = modifiers.includes("hyper-demon");
      if (spam && survival) problem(400, "Choose either Spam Mode or Hyper Demon.");
      const individual = spam || survival;
      if (modifiers.includes("counterattack") && !individual) problem(400, "Counterattack requires Spam Mode or Hyper Demon.");
      const rounds = individual ? 0 : body.rounds;
      const lives = (individual || room.mode === phoneMode) && !integer(body.lives) ? room.settings?.lives ?? 3 : body.lives;
      const turnSeconds = individual ? 0 : body.turnSeconds ?? 60;
      if (!integer(lives) || !integer(rounds) || !integer(turnSeconds) || (turnSeconds !== 0 && turnSeconds < 5) || turnSeconds > 600) problem(400, "Enter valid settings. Turn time must be 0 for unlimited or 5 to 600 seconds.");
      const settings = { lives, rounds, turnSeconds, stats: room.stats };
      const eligible = room.players.filter(member => !member.departed).map(member => member.id);
      if (referenceModes.has(room.mode) && (body.referencePlayers !== undefined || body.showReference === true)) {
        const players = body.referencePlayers ?? eligible;
        if (!Array.isArray(players) || !players.length || players.some(id => !eligible.includes(id))) {
          problem(400, "Select at least one player for Show reference.");
        }
        settings.referencePlayers = [...new Set(players)];
      }
      if (modifiers.includes("multiple-choice")) {
        const { count = 4, players = eligible } = body.choices ?? {};
        if (!Number.isInteger(count) || count < 3 || count > 5) problem(400, "Choose between three and five answer options.");
        if (!Array.isArray(players) || !players.length || players.some(id => !eligible.includes(id))) problem(400, "Select at least one player in the room.");
        settings.choices = { count, players: [...new Set(players)] };
      }
      if (spam) {
        const minutes = body.spamMinutes ?? 2;
        if (!Number.isFinite(minutes) || minutes < 0.01 || minutes > 1440) problem(400, "Enter a Spam Mode match length between 0.01 and 1440 minutes.");
        settings.spamMinutes = minutes;
      }
      if (room.mode === "line") {
        settings.modifiers = [...new Set(modifiers)];
      }
      if (room.mode === "marathon") {
        settings.modifiers = [...new Set(modifiers)];
        const weights = Object.fromEntries(Object.keys(marathonModes).map(mode => [mode, marathonWeight(body.marathonWeights, mode)]));
        if (!Object.values(weights).every(weight => integer(weight) && weight <= maxMarathonFrequency)) {
          problem(400, "Set each Marathon frequency to a whole number from 0 to 5.");
        }
        const players = individual ? 1 : room.players.filter(member => !member.departed).length;
        if (!marathonOptions(weights, players).length) problem(400, "Set at least one available Marathon mode above 0.");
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
      if (room.mode === "line" && body.action === "guess") {
        requirePhase(room, "guessing", "line-final");
        if (body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This question is no longer available.");
        const round = room.round;
        const line = round.line;
        if (!validOnlineGuess("line", body.guess)) problem(400, "Enter a valid guess.");
        if (line.solved.has(player.id)) problem(409, "You already guessed this Pokémon.");
        const correct = matchesPokemonGuess("line", round.answer, body.guess);
        if (line.animation) {
          if (body.phase && body.phase !== room.phase) problem(409, "The animation just finished. Submit your final guess.");
          if (room.phase === "guessing") {
            line.attempts.set(player.id, (line.attempts.get(player.id) || 0) + 1);
            if (correct) {
              const elapsedMs = Math.max(0, now - line.startedAt);
              const points = lineAnimationScore(elapsedMs, line.decayStartMs, line.totalDurationMs);
              line.solved.set(player.id, { points, elapsedMs, finalGuess: false, guess: body.guess });
              progressLineRound(room);
              touch(room);
              return { correct: true, points };
            }
            const wrong = line.wrongGuesses[player.id] ??= [];
            wrong.push(body.guess);
            if (wrong.length > 20) wrong.shift();
            line.sharedWrongGuesses.push({ id: body.guess.id, speciesId: body.guess.speciesId, playerId: player.id });
            if (line.sharedWrongGuesses.length > 60) line.sharedWrongGuesses.shift();
            touch(room);
            return { correct: false };
          }
          // line-final phase: one final guess
          if (line.finalGuesses.has(player.id) || line.finalTimedOut.has(player.id)) problem(409, "You have used your final guess.");
          line.finalGuesses.set(player.id, { guess: body.guess, correct });
          if (correct) {
            line.solved.set(player.id, { points: 60, elapsedMs: line.totalDurationMs, finalGuess: true, guess: body.guess });
          }
          progressLineRound(room);
          touch(room);
          return { correct, points: correct ? 60 : 0, finalGuess: true };
        }
        // Normal 5-round Line mode
        requirePhase(room, "guessing");
        if (line.stageMoves.has(player.id)) problem(409, "You already acted in this stage.");
        const stage = line.stage;
        if (correct) {
          const points = lineStageScore(stage);
          line.solved.set(player.id, { stage, points, guess: body.guess });
          line.stageMoves.set(player.id, { type: "solved", guess: body.guess });
          (line.history[player.id] ??= [])[stage] = "solved";
          progressLineRound(room);
          touch(room);
          return { correct: true, points, stage };
        }
        line.stageMoves.set(player.id, { type: "wrong", guess: body.guess });
        (line.history[player.id] ??= [])[stage] = "wrong";
        (line.wrongGuesses[player.id] ??= []).push(body.guess);
        line.stageWrongGuesses.push({ id: body.guess.id, speciesId: body.guess.speciesId, playerId: player.id });
        progressLineRound(room);
        touch(room);
        return { correct: false, stage };
      }
      requirePhase(room, "guessing");
      if (body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This question is no longer available.");
      const round = room.round;
      if (round.guesses.has(player.id) || round.timedOut.has(player.id)) problem(409, "Your turn is already complete.");
      if (room.mode === "question" && round.active !== player.id) problem(409, "Wait for your turn.");
      if (body.action === "guess") {
        if (!validOnlineGuess(room.mode, body.guess)) problem(400, "Enter a valid guess.");
        enforceAnswerChoice(room, player, round, body.guess);
        if (room.mode === "question" && !round.questions.finalTurn && matchesPokemonGuess(room.mode, round.answer, body.guess)) {
          round.questions.finalTurn = round.questions.history.length + 1;
          round.questions.firstSolver = player.id;
          round.guesses.clear();
          round.timedOut.clear();
        }
        round.guesses.set(player.id, body.guess);
        if (player.hyper) player.hyper.rounds += 1;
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
    case "skip": {
      if (room.mode === "line" && room.phase === "guessing" && room.round?.line && !room.round.line.animation) {
        if (body.sequence !== room.sequence || !eligible(room, player)) problem(409, "This round cannot be skipped.");
        const line = room.round.line;
        if (line.solved.has(player.id) || line.stageMoves.has(player.id)) problem(409, "You already acted in this stage.");
        line.stageMoves.set(player.id, { type: "skip" });
        (line.history[player.id] ??= [])[line.stage] = "skip";
        progressLineRound(room);
        break;
      }
      if (body.sequence !== room.sequence || !canSkipRound(room, player)) problem(409, "This round cannot be skipped.");
      (room.round.skipped ??= new Set()).add(player.id);
      hyperDemon.adjust(player, Date.now(), 0, true);
      if (room.round.doodle) doodleProgress(room);
      else revealWhenReady(room);
      break;
    }
    case "ink":
    case "pick-doodle":
    case "ready-doodle":
    case "rank-doodle":
    case "describe-phone":
    case "guess-phone":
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
      requirePhase(room, "preparing", "guessing", "line-final", "race", ...doodlePhases);
      if (body.sequence !== room.sequence) problem(409, "This game is no longer current.");
      finishGame(room);
      break;
    case "kick": {
      requirePhase(room, "lobby");
      const member = room.players.find(candidate => candidate.id === body.playerId && !candidate.departed);
      if (!member || member.id === room.host) problem(400, "Choose a guest in the lobby to remove.");
      member.kicked = true;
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

const api = { act, counterTarget, createRoom, doodleChoiceCount, doodleModes, expirePlayers, expireReservedSeats, garticMinimumPoints, inkColours, isAvatar, join, marathonModes, marathonOptions, maxMarathonFrequency, maxPhoneDescription, maxPlayers, phoneMode, referenceModes,
  marathonWeight, nextDeadline, pickMarathonMode, playerName, problem, removePlayer, requirePhase, reserveSeat, resumeSeat, snapshot, tick };
if (typeof module === "object" && module.exports) module.exports = api;
else root.PokedexRooms = api;
})(globalThis);
