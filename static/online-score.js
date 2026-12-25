(function (root) {
  "use strict";

  const SHINY_COLOUR_LIMIT = .24;
  const SHINY_LIGHTNESS_WEIGHT = .7;
  const SHINY_HUE_WEIGHT = 1.5;

  function rgbToOklab([r, g, b]) {
    const [red, green, blue] = [r, g, b].map(value => {
      const channel = value / 255;
      return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
    });
    const l = Math.cbrt(.4122214708 * red + .5363325363 * green + .0514459929 * blue);
    const m = Math.cbrt(.2119034982 * red + .6806995451 * green + .1073969566 * blue);
    const s = Math.cbrt(.0883024619 * red + .2817188376 * green + .6299787005 * blue);
    return [
      .2104542553 * l + .793617785 * m - .0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + .4505937099 * s,
      .0259040371 * l + .7827717662 * m - .808675766 * s
    ];
  }

  function colourDistance(a, b, lightnessWeight = 1) {
    return Math.hypot((a[0] - b[0]) * lightnessWeight, a[1] - b[1], a[2] - b[2]);
  }

  function rampPosition(value, start, end) {
    return Math.max(0, Math.min(1, (value - start) / (end - start)));
  }

  function smoothRamp(position) {
    return position ** 2 * (3 - 2 * position);
  }

  function rampArea(value, start, end) {
    const position = rampPosition(value, start, end);
    return (end - start) * position ** 3 * (1 - position / 2) + Math.max(0, value - end);
  }

  function shinyLightness(lightness) {
    // Map each swatch before comparing it so a closer grey always scores at least as well.
    const shadowArea = rampArea(lightness, .105, .18) - rampArea(lightness, .21, .36);
    return lightness + .75 * shadowArea;
  }

  function shinyPoints(guess, answer) {
    const toOklab = hex => rgbToOklab(hex.slice(1).match(/../g).map(channel => parseInt(channel, 16)));
    const from = toOklab(guess);
    const to = toOklab(answer);
    const fromChroma = Math.hypot(from[1], from[2]);
    const toChroma = Math.hypot(to[1], to[2]);
    const chromaDifference = fromChroma - toChroma;
    const hueDistanceSquared = Math.max(0, (from[1] - to[1]) ** 2 + (from[2] - to[2]) ** 2 - chromaDifference ** 2);
    const darker = Math.min(from[0], to[0]);
    const hueVisibility = rampPosition(darker, .15, .4);
    const hueWeight = 1 + (SHINY_HUE_WEIGHT - 1) * hueVisibility;
    const shadowStrength = smoothRamp(rampPosition(darker, .105, .18)) * (1 - smoothRamp(rampPosition(darker, .21, .36)));
    // A clear shared hue makes changes in brightness and saturation less costly.
    const chromaStrength = smoothRamp(rampPosition(Math.min(fromChroma, toChroma), .04, .10));
    const hueCosine = chromaStrength ? (from[1] * to[1] + from[2] * to[2]) / (fromChroma * toChroma) : 0;
    const hueAgreement = smoothRamp(rampPosition(hueCosine, .866, .99));
    const sharedHue = hueAgreement * chromaStrength * smoothRamp(rampPosition(darker, .36, .6));
    const lightnessDistance = SHINY_LIGHTNESS_WEIGHT * (shinyLightness(from[0]) - shinyLightness(to[0])) * (1 - .34 * sharedHue);
    const colourDifference = Math.hypot(chromaDifference * (1 - .25 * sharedHue), hueWeight * Math.sqrt(hueDistanceSquared));
    const distance = Math.hypot(lightnessDistance, colourDifference * (1 + 3.4 * shadowStrength));
    return distance >= SHINY_COLOUR_LIMIT ? 0 : Math.max(1, Math.round(100 * (1 - distance / SHINY_COLOUR_LIMIT)));
  }

  function questionScore(turn) {
    if (turn <= 5) return 100;
    if (turn === 6) return 80;
    if (turn === 7) return 60;
    if (turn === 8) return 40;
    if (turn === 9) return 20;
    return 10;
  }

  const lineStagePoints = Object.freeze([150, 120, 100, 80, 60]);

  function lineStageScore(stage) {
    return lineStagePoints[stage] ?? 0;
  }

  function lineAnimationScore(elapsedMs, decayStartMs, totalDurationMs) {
    if (!Number.isFinite(elapsedMs) || elapsedMs <= decayStartMs) return 150;
    if (!Number.isFinite(totalDurationMs) || totalDurationMs <= decayStartMs || elapsedMs >= totalDurationMs) return 60;
    const progress = (elapsedMs - decayStartMs) / (totalDurationMs - decayStartMs);
    return Math.max(60, Math.min(150, Math.round(150 - 90 * progress)));
  }

  function scoreDiff(diff, tolerance, maxPoints, exactBonus) {
    if (diff === 0) return maxPoints + exactBonus;
    if (diff > tolerance) return 0;
    return Math.max(5, Math.round(maxPoints * (1 - diff / tolerance)));
  }

  const speciesGuessModes = new Set(["number", "description", "stats", "question"]);

  function matchesPokemonGuess(mode, answer, guess) {
    return speciesGuessModes.has(mode) ? guess.speciesId === answer.speciesId : guess.id === answer.id;
  }

  function validOnlineGuess(mode, guess) {
    if (mode === "all") return Array.isArray(guess) && guess.length === 6 && guess.every(Number.isFinite);
    if (mode === "shiny") return typeof guess === "string" && /^#[0-9a-f]{6}$/i.test(guess);
    if (["best", "total", "specific", "height", "weight"].includes(mode)) return Number.isFinite(guess);
    return Number.isSafeInteger(guess?.id) && guess.id > 0 && Number.isSafeInteger(guess.speciesId) && guess.speciesId > 0;
  }

  function scoreOnlineGuess(mode, answer, guess, turn) {
    let points;
    if (mode === "all") {
      const diffs = answer.stats.map((stat, index) => Math.abs(stat - guess[index]));
      const total = diffs.reduce((sum, diff) => sum + diff, 0);
      points = diffs.reduce((sum, diff) => sum + scoreDiff(diff, 45, 25, 8), total === 0 ? 52 : 0);
      return { points, lose: total > 150 };
    }
    if (mode === "shiny") {
      points = shinyPoints(guess, answer.colour);
    } else if (answer.target) {
      const { value, tolerance } = answer.target;
      const diff = Math.abs(guess - value);
      points = scoreDiff(diff, tolerance, 100, mode === "total" ? 20 : 50);
    } else if (mode === "number") {
      const diff = Math.abs(guess.speciesId - answer.speciesId);
      points = scoreDiff(diff, 150, 100, 50);
    } else {
      points = matchesPokemonGuess(mode, answer, guess) ? (mode === "question" ? questionScore(turn) : 100) : 0;
      return { points, lose: points === 0 && (mode !== "question" || turn >= 10) };
    }
    return { points, lose: points === 0 };
  }

  const hyperDrainInterval = 6;
  const hyperDrainIncrease = 0.1;
  const hyperAnswerPenalty = 0.2;

  const hyperDemon = {
    create: () => ({ balance: 500, startedAt: null, measuredAt: null, endedAt: null, penalties: 0, rounds: 0, history: [] }),
    start(state, now) {
      if (state.startedAt === null) state.startedAt = state.measuredAt = now;
    },
    rate(state, now) {
      const elapsedSeconds = state.startedAt === null ? 0 : Math.max(0, (state.endedAt ?? now) - state.startedAt) / 1000;
      const steps = Math.floor(elapsedSeconds / hyperDrainInterval);
      return 4 + steps * hyperDrainIncrease + state.penalties * hyperAnswerPenalty;
    },
    balance(state, now) {
      if (state.startedAt === null || state.endedAt !== null) return state.balance;
      const cost = time => {
        const seconds = Math.max(0, time - state.startedAt) / 1000;
        const steps = Math.floor(seconds / hyperDrainInterval);
        const ramp = hyperDrainInterval * steps * (steps - 1) / 2 + steps * (seconds % hyperDrainInterval);
        return (4 + state.penalties * hyperAnswerPenalty) * seconds + hyperDrainIncrease * ramp;
      };
      return Math.max(0, state.balance - (cost(Math.max(now, state.measuredAt)) - cost(state.measuredAt)));
    },
    deadline(state) {
      if (state.startedAt === null || state.endedAt !== null) return Infinity;
      let low = state.measuredAt, high = low + Math.ceil(state.balance / 4 * 1000);
      while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (this.balance(state, middle) > 0) low = middle + 1;
        else high = middle;
      }
      return low;
    },
    settle(player, now) {
      const state = player.hyper;
      if (!state || state.startedAt === null || state.endedAt !== null) return false;
      const balance = this.balance(state, now);
      if (balance === 0) {
        state.endedAt = this.deadline(state);
        player.lives = 0;
      }
      state.balance = balance;
      state.measuredAt = now;
      player.score = Math.ceil(balance);
      return state.endedAt !== null;
    },
    adjust(player, now, points, penalty = false) {
      if (!player.hyper) { player.score += points; return; }
      this.settle(player, now);
      if (player.hyper.endedAt !== null || player.departed) return;
      const state = player.hyper;
      state.balance += points;
      if (penalty) state.penalties += 1;
      if (state.startedAt !== null) (state.history ??= []).push([now - state.startedAt, state.balance, state.penalties]);
      player.score = Math.ceil(state.balance);
    },
    finish(player, now) {
      if (!player.hyper) return;
      this.settle(player, now);
      player.hyper.endedAt ??= now;
    },
    finishRank(player) {
      return player.hyper ? player.hyper.endedAt - (player.hyper.startedAt ?? player.hyper.endedAt) : player.score;
    },
    pointsOverTime(state) {
      const start = state.startedAt ?? state.endedAt ?? 0;
      const end = (state.endedAt ?? start) - start;
      const points = [[0, 500]];
      let from = { startedAt: 0, endedAt: null, measuredAt: 0, balance: 500, penalties: 0 };
      const ramp = hyperDrainInterval * 1000;
      const history = [...(state.history ?? []), [end, state.balance, state.penalties]];
      for (const [index, [time, balance, penalties]] of history.entries()) {
        for (let sample = (Math.floor(from.measuredAt / ramp) + 1) * ramp; sample < time; sample += ramp) {
          points.push([sample, this.balance(from, sample)]);
        }
        if (index < history.length - 1) points.push([time, this.balance(from, time)]);
        points.push([time, balance]);
        from = { ...from, measuredAt: time, balance, penalties };
      }
      return points;
    },
    compareResults(a, b) {
      return hyperDemon.finishRank(b) - hyperDemon.finishRank(a) || b.score - a.score;
    }
  };

  const choiceModes = new Set(["shadow", "shiny", "pixel", "section", "number", "description", "question", "stats",
    "best", "specific", "total", "all", "height", "weight"]);

  function sameStats(a, b) {
    return Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);
  }

  function scoreChoiceGuess(mode, answer, guess, spamOrHyperDemon = false) {
    const correct = mode === "shiny" ? guess.toLowerCase() === answer.colour.toLowerCase()
      : mode === "all" ? sameStats(answer.stats, guess)
      : answer.target ? guess === answer.target.value
      : matchesPokemonGuess(mode, answer, guess);
    return { points: correct ? (spamOrHyperDemon ? 50 : 80) : 0, lose: !correct };
  }

  function numberChoices(answer, count, random = Math.random) {
    const step = Math.max(1, Math.ceil(.15 * answer));
    const offsets = Array.from({ length: count }, (_, offset) => offset).filter(offset => offset === 0 || answer - offset * step > 0);
    const offset = offsets[Math.floor(random() * offsets.length)];
    return Array.from({ length: count }, (_, i) => Number((answer + (i - offset) * step).toPrecision(12)));
  }

  const api = { rgbToOklab, colourDistance, shinyPoints, questionScore, lineStagePoints, lineStageScore, lineAnimationScore, scoreDiff, validOnlineGuess, scoreOnlineGuess, scoreChoiceGuess, sameStats, hyperDemon, choiceModes, numberChoices, speciesGuessModes, matchesPokemonGuess };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PokedexScoring = api;
})(globalThis);
