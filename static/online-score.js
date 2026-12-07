(function (root) {
  "use strict";

  const SHINY_COLOUR_LIMIT = .24;
  const SHINY_LIGHTNESS_WEIGHT = .7;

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

  function shinyPoints(guess, answer) {
    const toOklab = hex => rgbToOklab(hex.slice(1).match(/../g).map(channel => parseInt(channel, 16)));
    const distance = colourDistance(toOklab(guess), toOklab(answer), SHINY_LIGHTNESS_WEIGHT);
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

  function scoreDiff(diff, tolerance, maxPoints, exactBonus) {
    if (diff === 0) return maxPoints + exactBonus;
    if (diff > tolerance) return 0;
    return Math.max(5, Math.round(maxPoints * (1 - diff / tolerance)));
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
      points = diffs.reduce((sum, diff) => sum + scoreDiff(diff, 45, 25, 8), total === 0 ? 80 : 0);
      return { points, lose: total > 150 };
    }
    if (mode === "shiny") {
      points = shinyPoints(guess, answer.colour);
    } else if (answer.target) {
      const { value, tolerance, exact } = answer.target;
      const diff = Math.abs(guess - value);
      points = scoreDiff(diff, tolerance, 100, exact) + (diff === 0 ? exact : 0);
    } else if (mode === "number") {
      const diff = Math.abs(guess.speciesId - answer.speciesId);
      points = scoreDiff(diff, 150, 100, 60) + (diff === 0 ? 60 : 0);
    } else {
      points = guess.id === answer.id ? mode === "question" ? questionScore(turn) : 100 : 0;
      return { points, lose: points === 0 && (mode !== "question" || turn >= 10) };
    }
    return { points, lose: points === 0 };
  }

  const api = { rgbToOklab, colourDistance, shinyPoints, questionScore, scoreDiff, validOnlineGuess, scoreOnlineGuess };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PokedexScoring = api;
})(globalThis);
