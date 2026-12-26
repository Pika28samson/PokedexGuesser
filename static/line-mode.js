(function (root) {
  "use strict";

  const ANALYSIS_SIZE = 380;
  const FFT_SAMPLES = 4096;
  const DRAW_SAMPLES = 4096;
  const MAX_FINALE_HARMONICS = 2048;
  const TARGET_ERRORS = [25, 20, 15, 10, 5];
  const FINALE_ERROR = 0.1;
  const STAGE_TIMINGS = [
    { grow: 0.5, draw: 3.5, hold: 0.8 },
    { grow: 1.0, draw: 4.5, hold: 0.8 },
    { grow: 1.0, draw: 5.2, hold: 0.8 },
    { grow: 1.0, draw: 6.0, hold: 0.8 },
    { grow: 1.0, draw: 7.0, hold: 0.0 }
  ];
  const FINALE_TIMING = { grow: 1.0, draw: 2.8, fade: 1.4 };
  const BEZIER_K = 0.5522847498;
  const TWO_PI = Math.PI * 2;

  function roundNum(value, digits = 4) {
    const scale = 10 ** digits;
    return Math.round(value * scale) / scale;
  }

  function smoothstep(x) {
    const t = Math.max(0, Math.min(1, x));
    return t * t * (3 - 2 * t);
  }

  // Iterative in-place radix-2 Cooley-Tukey FFT.
  // sign = -1 for forward DFT (e^{-2pi i k n / N}), sign = +1 for inverse (e^{+2pi i k n / N}).
  function fft(re, im, sign) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
        tmp = im[i]; im[i] = im[j]; im[j] = tmp;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const angle = (sign * TWO_PI) / len;
      const wStepRe = Math.cos(angle);
      const wStepIm = Math.sin(angle);
      for (let i = 0; i < n; i += len) {
        let wRe = 1;
        let wIm = 0;
        for (let j = 0; j < half; j++) {
          const uRe = re[i + j];
          const uIm = im[i + j];
          const vRe = re[i + j + half] * wRe - im[i + j + half] * wIm;
          const vIm = re[i + j + half] * wIm + im[i + j + half] * wRe;
          re[i + j] = uRe + vRe;
          im[i + j] = uIm + vIm;
          re[i + j + half] = uRe - vRe;
          im[i + j + half] = uIm - vIm;
          const nextWRe = wRe * wStepRe - wIm * wStepIm;
          wIm = wRe * wStepIm + wIm * wStepRe;
          wRe = nextWRe;
        }
      }
    }
  }

  function pointLineDistSq(p, a, b) {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq < 1e-12) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
    const projX = a[0] + t * dx;
    const projY = a[1] + t * dy;
    return (p[0] - projX) ** 2 + (p[1] - projY) ** 2;
  }

  function rdpSimplify(points, epsilon) {
    if (points.length <= 2) return points;
    const epsSq = epsilon * epsilon;
    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;
    const stack = [[0, points.length - 1]];
    while (stack.length) {
      const [start, end] = stack.pop();
      let maxDist = 0;
      let index = -1;
      for (let i = start + 1; i < end; i++) {
        const d = pointLineDistSq(points[i], points[start], points[end]);
        if (d > maxDist) {
          maxDist = d;
          index = i;
        }
      }
      if (maxDist > epsSq && index !== -1) {
        keep[index] = 1;
        stack.push([start, index], [index, end]);
      }
    }
    const out = [];
    for (let i = 0; i < points.length; i++) if (keep[i]) out.push(points[i]);
    return out;
  }

  // Corner-preserving polyline smoother: smooths pixel jitter along gentle curves
  // while keeping sharp corners (feathers, beaks, claws, spikes, horns) 100% crisp and un-melted!
  function smoothPreserveCorners(points, closed, passes = 2, cornerCos = 0.55) {
    let cur = points;
    for (let pass = 0; pass < passes; pass++) {
      const n = cur.length;
      if (n < 3) return cur;
      const next = new Array(n);
      for (let i = 0; i < n; i++) {
        if (!closed && (i === 0 || i === n - 1)) {
          next[i] = cur[i];
          continue;
        }
        const prev = cur[(i - 1 + n) % n];
        const curr = cur[i];
        const after = cur[(i + 1) % n];
        const ax = curr[0] - prev[0], ay = curr[1] - prev[1];
        const bx = after[0] - curr[0], by = after[1] - curr[1];
        const la = Math.hypot(ax, ay);
        const lb = Math.hypot(bx, by);
        if (la < 1e-5 || lb < 1e-5) {
          next[i] = curr;
          continue;
        }
        const cos = (ax * bx + ay * by) / (la * lb);
        if (cos < cornerCos) {
          // Sharp corner: preserve vertex exact position
          next[i] = curr;
        } else {
          // Smooth weight scales smoothly from 0 at cornerCos up to 0.5 on straight sections
          const w = 0.45 * Math.min(1, (cos - cornerCos) / (1 - cornerCos));
          const midX = 0.5 * (prev[0] + after[0]);
          const midY = 0.5 * (prev[1] + after[1]);
          next[i] = [curr[0] + w * (midX - curr[0]), curr[1] + w * (midY - curr[1])];
        }
      }
      cur = next;
    }
    return cur;
  }

  // Fast separable 1D Gaussian blur for Difference-of-Gaussians (XDoG) anime line-art extraction.
  function gaussianBlur(src, width, height, sigma) {
    const radius = Math.max(1, Math.ceil(sigma * 2.5));
    const kLen = radius * 2 + 1;
    const kernel = new Float32Array(kLen);
    let sum = 0;
    const inv2s2 = 1 / (2 * sigma * sigma);
    for (let i = -radius; i <= radius; i++) {
      const v = Math.exp(-i * i * inv2s2);
      kernel[i + radius] = v;
      sum += v;
    }
    for (let i = 0; i < kLen; i++) kernel[i] /= sum;

    const tmp = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        let acc = 0;
        for (let k = -radius; k <= radius; k++) {
          const xx = x + k < 0 ? 0 : x + k >= width ? width - 1 : x + k;
          acc += src[row + xx] * kernel[k + radius];
        }
        tmp[row + x] = acc;
      }
    }

    const out = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = y * width;
      for (let x = 0; x < width; x++) {
        let acc = 0;
        for (let k = -radius; k <= radius; k++) {
          const yy = y + k < 0 ? 0 : y + k >= height ? height - 1 : y + k;
          acc += tmp[yy * width + x] * kernel[k + radius];
        }
        out[row + x] = acc;
      }
    }
    return out;
  }

  function blurField3x3(src, width, height) {
    const out = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
      const y0 = Math.max(0, y - 1) * width;
      const y1 = y * width;
      const y2 = Math.min(height - 1, y + 1) * width;
      for (let x = 0; x < width; x++) {
        const x0 = Math.max(0, x - 1);
        const x2 = Math.min(width - 1, x + 1);
        out[y1 + x] = (
          src[y0 + x0] + 2 * src[y0 + x] + src[y0 + x2] +
          2 * src[y1 + x0] + 4 * src[y1 + x] + 2 * src[y1 + x2] +
          src[y2 + x0] + 2 * src[y2 + x] + src[y2 + x2]
        ) * 0.0625;
      }
    }
    return out;
  }

  function polylineLength(points, closed = false) {
    let total = 0;
    for (let i = 1; i < points.length; i++) {
      total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    }
    if (closed && points.length > 2) {
      total += Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]);
    }
    return total;
  }

  // Sub-pixel linearly-interpolated Marching Squares on a smooth scalar field.
  // Eliminates pixel staircasing by interpolating exact iso-contour crossings.
  function extractIsoContours(field, width, height, threshold = 127.5) {
    const pw = width + 2;
    const ph = height + 2;
    const padded = new Float32Array(pw * ph);
    for (let y = 0; y < height; y++) {
      padded.set(field.subarray(y * width, (y + 1) * width), (y + 1) * pw + 1);
    }

    const stride = pw * 2 + 2;
    const nextMap = new Map();
    const posMap = new Map();

    const interp = (a, b) => {
      const denom = b - a;
      if (Math.abs(denom) < 1e-6) return 0.5;
      return Math.max(0.05, Math.min(0.95, (threshold - a) / denom));
    };

    const addEdge = (k1, p1, k2, p2) => {
      if (!posMap.has(k1)) posMap.set(k1, p1);
      if (!posMap.has(k2)) posMap.set(k2, p2);
      const existing = nextMap.get(k1);
      if (existing === undefined) nextMap.set(k1, k2);
      else if (Array.isArray(existing)) existing.push(k2);
      else nextMap.set(k1, [existing, k2]);
    };

    for (let y = 0; y < ph - 1; y++) {
      const row0 = y * pw;
      const row1 = row0 + pw;
      const ty = 2 * y;
      const my = ty + 1;
      const by = ty + 2;
      for (let x = 0; x < pw - 1; x++) {
        const vTL = padded[row0 + x];
        const vTR = padded[row0 + x + 1];
        const vBR = padded[row1 + x + 1];
        const vBL = padded[row1 + x];
        const tl = vTL >= threshold ? 1 : 0;
        const tr = vTR >= threshold ? 1 : 0;
        const br = vBR >= threshold ? 1 : 0;
        const bl = vBL >= threshold ? 1 : 0;
        const code = (tl << 3) | (tr << 2) | (br << 1) | bl;
        if (code === 0 || code === 15) continue;

        const lx = 2 * x;
        const mx = lx + 1;
        const rx = lx + 2;

        const kTop = ty * stride + mx;
        const kRight = my * stride + rx;
        const kBottom = by * stride + mx;
        const kLeft = my * stride + lx;

        const pTop = [x + interp(vTL, vTR) - 1, y - 1];
        const pRight = [x + 1 - 1, y + interp(vTR, vBR) - 1];
        const pBottom = [x + interp(vBL, vBR) - 1, y + 1 - 1];
        const pLeft = [x - 1, y + interp(vTL, vBL) - 1];

        switch (code) {
          case 1: addEdge(kLeft, pLeft, kBottom, pBottom); break;
          case 2: addEdge(kBottom, pBottom, kRight, pRight); break;
          case 3: addEdge(kLeft, pLeft, kRight, pRight); break;
          case 4: addEdge(kRight, pRight, kTop, pTop); break;
          case 5: addEdge(kLeft, pLeft, kBottom, pBottom); addEdge(kRight, pRight, kTop, pTop); break;
          case 6: addEdge(kBottom, pBottom, kTop, pTop); break;
          case 7: addEdge(kLeft, pLeft, kTop, pTop); break;
          case 8: addEdge(kTop, pTop, kLeft, pLeft); break;
          case 9: addEdge(kTop, pTop, kBottom, pBottom); break;
          case 10: addEdge(kTop, pTop, kLeft, pLeft); addEdge(kBottom, pBottom, kRight, pRight); break;
          case 11: addEdge(kTop, pTop, kRight, pRight); break;
          case 12: addEdge(kRight, pRight, kLeft, pLeft); break;
          case 13: addEdge(kRight, pRight, kBottom, pBottom); break;
          case 14: addEdge(kBottom, pBottom, kLeft, pLeft); break;
        }
      }
    }

    const contours = [];
    const popNext = (key) => {
      const val = nextMap.get(key);
      if (val === undefined) return undefined;
      if (Array.isArray(val)) {
        const next = val.pop();
        if (!val.length) nextMap.delete(key);
        return next;
      }
      nextMap.delete(key);
      return val;
    };

    while (nextMap.size > 0) {
      const startKey = nextMap.keys().next().value;
      const loop = [];
      let cur = startKey;
      while (true) {
        const p = posMap.get(cur);
        if (p) loop.push(p);
        const next = popNext(cur);
        if (next === undefined || next === startKey) break;
        cur = next;
      }
      if (loop.length >= 4) contours.push(loop);
    }

    contours.sort((a, b) => polylineLength(b, true) - polylineLength(a, true));
    return contours;
  }

  // Zhang-Suen morphological skeleton thinning: reduces ink strokes to clean 1px centerlines
  // so thin outlines never produce noisy double-walled edges.
  function zhangSuenThin(binary, width, height) {
    const img = new Uint8Array(binary);
    const toRemove = new Uint8Array(width * height);
    let changed = true;
    let iter = 0;
    while (changed && iter < 18) {
      changed = false;
      iter++;
      for (let step = 0; step < 2; step++) {
        toRemove.fill(0);
        let count = 0;
        for (let y = 1; y < height - 1; y++) {
          const row = y * width;
          for (let x = 1; x < width - 1; x++) {
            const i = row + x;
            if (!img[i]) continue;
            const p2 = img[i - width];
            const p3 = img[i - width + 1];
            const p4 = img[i + 1];
            const p5 = img[i + width + 1];
            const p6 = img[i + width];
            const p7 = img[i + width - 1];
            const p8 = img[i - 1];
            const p9 = img[i - width - 1];
            const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
            if (B < 2 || B > 6) continue;
            const A = (!p2 && p3 ? 1 : 0) + (!p3 && p4 ? 1 : 0) + (!p4 && p5 ? 1 : 0) + (!p5 && p6 ? 1 : 0) +
                      (!p6 && p7 ? 1 : 0) + (!p7 && p8 ? 1 : 0) + (!p8 && p9 ? 1 : 0) + (!p9 && p2 ? 1 : 0);
            if (A !== 1) continue;
            if (step === 0) {
              if (p2 * p4 * p6 !== 0 || p4 * p6 * p8 !== 0) continue;
            } else {
              if (p2 * p4 * p8 !== 0 || p2 * p6 * p8 !== 0) continue;
            }
            toRemove[i] = 1;
            count++;
          }
        }
        if (count > 0) {
          changed = true;
          for (let i = 0; i < img.length; i++) if (toRemove[i]) img[i] = 0;
        }
      }
    }
    return img;
  }

  // Extract crisp artist line art from colored Pokémon official artwork using Multi-Channel XDoG
  // (Difference of Gaussians: G(sigma=2.2) - G(sigma=0.7)).
  // - Peaks sharply right on the 1px centerline of EVERY dark/colored ink stroke (feathers, eyes,
  //   beaks, claws, armor seams, Arceus's wheel, Miraidon's visor, Seel's tongue/mouth)
  // - Naturally negative on glossy white/cyan specular highlights (zero shine blobs!)
  // - Near zero on flat fills and soft cel-shading gradients (zero shading artifacts!)
  // - Uses corner-preserving smoothing so sharp beaks, claws, spikes, and feather tips stay razor-sharp!
  function extractInternalEdges(imageData, alphaField, mask, outerPerimeter) {
    const { data, width, height } = imageData;
    const size = width * height;

    // Tight 2px 4-neighbor erosion keeps outer border from double-tracing while preserving eyes/beaks near head edge
    let interior = new Uint8Array(size);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const i = row + x;
        if (mask[i] && mask[i - 1] && mask[i + 1] && mask[i - width] && mask[i + width]) interior[i] = 1;
      }
    }
    const interior2 = new Uint8Array(size);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const i = row + x;
        if (interior[i] && interior[i - 1] && interior[i + 1] && interior[i - width] && interior[i + width]) {
          interior2[i] = 1;
        }
      }
    }
    interior = interior2;

    // Premultiply/fill transparent background pixels with nearest opaque neighbor color (simple 3-pass dilation)
    // so Gaussian blur G2 never darkens or brightens across the alpha boundary!
    const rField = new Float32Array(size);
    const gField = new Float32Array(size);
    const bField = new Float32Array(size);
    const lField = new Float32Array(size);
    const filled = new Uint8Array(mask);
    for (let i = 0; i < size; i++) {
      if (!mask[i]) continue;
      const p = i * 4;
      rField[i] = data[p];
      gField[i] = data[p + 1];
      bField[i] = data[p + 2];
      lField[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }
    const offsets4 = [-width, 1, width, -1];
    let curFilled = filled;
    for (let pass = 0; pass < 6; pass++) {
      const nextFilled = new Uint8Array(curFilled);
      for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        for (let x = 1; x < width - 1; x++) {
          const i = row + x;
          if (curFilled[i]) continue;
          let sr = 0, sg = 0, sb = 0, sl = 0, cnt = 0;
          for (let k = 0; k < 4; k++) {
            const nb = i + offsets4[k];
            if (curFilled[nb]) {
              sr += rField[nb]; sg += gField[nb]; sb += bField[nb]; sl += lField[nb]; cnt++;
            }
          }
          if (cnt > 0) {
            rField[i] = sr / cnt; gField[i] = sg / cnt; bField[i] = sb / cnt; lField[i] = sl / cnt;
            nextFilled[i] = 1;
          }
        }
      }
      curFilled = nextFilled;
    }

    // Multi-channel Difference of Gaussians: G(sigma=2.3) - G(sigma=0.75)
    // Positive peaks sit dead-center on dark/colored ink lines; bright highlights are negative!
    const lFine = gaussianBlur(lField, width, height, 0.75);
    const lCoarse = gaussianBlur(lField, width, height, 2.3);
    const rFine = gaussianBlur(rField, width, height, 0.75);
    const rCoarse = gaussianBlur(rField, width, height, 2.3);
    const gFine = gaussianBlur(gField, width, height, 0.75);
    const gCoarse = gaussianBlur(gField, width, height, 2.3);
    const bFine = gaussianBlur(bField, width, height, 0.75);
    const bCoarse = gaussianBlur(bField, width, height, 2.3);

    const dog = new Float32Array(size);
    const positiveVals = [];
    for (let i = 0; i < size; i++) {
      if (!interior[i]) continue;
      const dL = lCoarse[i] - lFine[i];
      const dR = (rCoarse[i] - rFine[i]) * 0.9;
      const dG = (gCoarse[i] - gFine[i]) * 0.9;
      const dB = (bCoarse[i] - bFine[i]) * 0.9;
      const v = Math.max(dL, dR, dG, dB);
      if (v > 2) {
        dog[i] = v;
        positiveVals.push(v);
      }
    }

    if (positiveVals.length < 12) return [];
    positiveVals.sort((a, b) => a - b);
    // Calibrated adaptive threshold: catches all crisp anime ink lines while skipping soft shading
    const p78 = positiveVals[Math.floor(positiveVals.length * 0.78)];
    const high = Math.min(18, Math.max(10.5, p78 * 0.95));
    const low = high * 0.48;

    const offsets = [-width - 1, -width, -width + 1, -1, 1, width - 1, width, width + 1];
    const lineMask = new Uint8Array(size);
    const queue = [];
    for (let i = 0; i < size; i++) {
      if (dog[i] >= high) {
        lineMask[i] = 1;
        queue.push(i);
      }
    }
    let head = 0;
    while (head < queue.length) {
      const i = queue[head++];
      for (let k = 0; k < 8; k++) {
        const nb = i + offsets[k];
        if (nb >= 0 && nb < size && !lineMask[nb] && dog[nb] >= low) {
          lineMask[nb] = 1;
          queue.push(nb);
        }
      }
    }

    // Also detect true color boundaries without dark ink (e.g. Seel's pink tongue, Voltorb's equator)
    // using opponent-chroma gradient (immune to shadows & luminance highlights!)
    const lineNear = new Uint8Array(size);
    for (let y = 2; y < height - 2; y++) {
      const row = y * width;
      for (let x = 2; x < width - 2; x++) {
        const i = row + x;
        if (!lineMask[i]) continue;
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) lineNear[(y + dy) * width + (x + dx)] = 1;
        }
      }
    }
    const oppRG = new Float32Array(size);
    const oppYB = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      oppRG[i] = rFine[i] - gFine[i];
      oppYB[i] = 0.5 * (rFine[i] + gFine[i]) - bFine[i];
    }
    const cMag = new Float32Array(size);
    const cDir = new Uint8Array(size);
    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const i = y * width + x;
        if (!interior[i] || lineNear[i]) continue;
        const gxRG = -oppRG[i - width - 1] + oppRG[i - width + 1] - 2 * oppRG[i - 1] + 2 * oppRG[i + 1] - oppRG[i + width - 1] + oppRG[i + width + 1];
        const gyRG = -oppRG[i - width - 1] - 2 * oppRG[i - width] - oppRG[i - width + 1] + oppRG[i + width - 1] + 2 * oppRG[i + width] + oppRG[i + width + 1];
        const gxYB = -oppYB[i - width - 1] + oppYB[i - width + 1] - 2 * oppYB[i - 1] + 2 * oppYB[i + 1] - oppYB[i + width - 1] + oppYB[i + width + 1];
        const gyYB = -oppYB[i - width - 1] - 2 * oppYB[i - width] - oppYB[i - width + 1] + oppYB[i + width - 1] + 2 * oppYB[i + width] + oppYB[i + width + 1];
        const mRG = Math.hypot(gxRG, gyRG);
        const mYB = Math.hypot(gxYB, gyYB);
        const m = Math.hypot(mRG, mYB);
        if (m < 105) continue;
        cMag[i] = m;
        const bGx = mRG >= mYB ? gxRG : gxYB;
        const bGy = mRG >= mYB ? gyRG : gyYB;
        let ang = Math.atan2(bGy, bGx) * (180 / Math.PI);
        if (ang < 0) ang += 180;
        if (ang < 22.5 || ang >= 157.5) cDir[i] = 0;
        else if (ang < 67.5) cDir[i] = 1;
        else if (ang < 112.5) cDir[i] = 2;
        else cDir[i] = 3;
      }
    }
    const cNms = new Float32Array(size);
    const cQueue = [];
    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const i = y * width + x;
        const m = cMag[i];
        if (m < 105) continue;
        let n1 = 0, n2 = 0;
        switch (cDir[i]) {
          case 0: n1 = cMag[i - 1]; n2 = cMag[i + 1]; break;
          case 1: n1 = cMag[i - width - 1]; n2 = cMag[i + width + 1]; break;
          case 2: n1 = cMag[i - width]; n2 = cMag[i + width]; break;
          case 3: n1 = cMag[i - width + 1]; n2 = cMag[i + width - 1]; break;
        }
        if (m >= n1 && m >= n2) {
          cNms[i] = m;
          if (m >= 185) {
            lineMask[i] = 1;
            cQueue.push(i);
          }
        }
      }
    }
    let cqHead = 0;
    while (cqHead < cQueue.length) {
      const i = cQueue[cqHead++];
      for (let k = 0; k < 8; k++) {
        const nb = i + offsets[k];
        if (nb >= 0 && nb < size && !lineMask[nb] && cNms[nb] >= 110) {
          lineMask[nb] = 1;
          cQueue.push(nb);
        }
      }
    }

    // Morphological 1px close bridges anti-aliased gaps, then Zhang-Suen thins to exact 1px centerlines
    const dilated = new Uint8Array(size);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const i = row + x;
        if (!interior[i]) continue;
        if (lineMask[i] || lineMask[i - 1] || lineMask[i + 1] || lineMask[i - width] || lineMask[i + width]) {
          dilated[i] = 1;
        }
      }
    }
    const closedMask = new Uint8Array(size);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const i = row + x;
        if (dilated[i] && dilated[i - 1] && dilated[i + 1] && dilated[i - width] && dilated[i + width]) {
          closedMask[i] = 1;
        }
      }
    }
    const skeleton = zhangSuenThin(closedMask, width, height);

    // Recover tiny high-contrast compact dark dots (e.g. Ditto/Quagsire dot eyes, nostrils)
    // that Zhang-Suen collapses to 1-3 pixels and would otherwise be dropped.
    const dotLoops = [];
    const seenMask = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      if (!closedMask[i] || seenMask[i]) continue;
      const comp = [i];
      seenMask[i] = 1;
      let qh = 0, skelCnt = 0, maxD = 0, minLum = 255, sx = 0, sy = 0;
      let minX = width, maxX = 0, minY = height, maxY = 0;
      while (qh < comp.length) {
        const cur = comp[qh++];
        const cy = Math.floor(cur / width), cx = cur - cy * width;
        sx += cx + 0.5; sy += cy + 0.5;
        if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
        if (skeleton[cur]) skelCnt++;
        if (dog[cur] > maxD) maxD = dog[cur];
        if (lField[cur] < minLum) minLum = lField[cur];
        for (let k = 0; k < 8; k++) {
          const nb = cur + offsets[k];
          if (nb >= 0 && nb < size && closedMask[nb] && !seenMask[nb]) {
            seenMask[nb] = 1;
            comp.push(nb);
          }
        }
      }
      const bw = maxX - minX + 1, bh = maxY - minY + 1;
      const aspect = Math.max(bw, bh) / Math.max(1, Math.min(bw, bh));
      if (comp.length >= 4 && comp.length <= 40 && skelCnt <= 3 && maxD >= 32 && minLum <= 95 && bw <= 8 && bh <= 8 && aspect <= 1.8) {
        const cx = sx / comp.length, cy = sy / comp.length;
        // Ensure dot is well inside the silhouette (not a clipped notch near the outer border)
        const ix = Math.round(cx), iy = Math.round(cy);
        let awayFromEdge = ix >= 8 && ix < width - 8 && iy >= 8 && iy < height - 8;
        if (awayFromEdge) {
          for (let dd = 1; dd <= 7 && awayFromEdge; dd++) {
            if (!mask[iy * width + (ix - dd)] || !mask[iy * width + (ix + dd)] ||
                !mask[(iy - dd) * width + ix] || !mask[(iy + dd) * width + ix]) {
              awayFromEdge = false;
            }
          }
        }
        if (awayFromEdge) {
          // Also verify the dot sits in open fill (isolated from adjacent strokes by >= 4px)
          const compSet = new Set(comp);
          let isolated = true;
          const y0 = Math.max(0, minY - 4), y1 = Math.min(height - 1, maxY + 4);
          const x0 = Math.max(0, minX - 4), x1 = Math.min(width - 1, maxX + 4);
          for (let yy = y0; yy <= y1 && isolated; yy++) {
            const rOff = yy * width;
            for (let xx = x0; xx <= x1; xx++) {
              const idx = rOff + xx;
              if (closedMask[idx] && !compSet.has(idx)) { isolated = false; break; }
            }
          }
          if (isolated) {
            const r = Math.max(2.0, Math.min(3.8, Math.sqrt(comp.length / Math.PI) * 0.85));
            const pts = [];
            for (let a = 0; a < 8; a++) {
              const ang = (a / 8) * TWO_PI;
              pts.push([cx + r * Math.cos(ang), cy + r * Math.sin(ang)]);
            }
            dotLoops.push({ points: pts, closed: true, length: TWO_PI * r, score: 40 + maxD });
          }
        }
      }
    }

    // Prune tiny 1-2px skeleton junction spurs
    for (let pass = 0; pass < 2; pass++) {
      const prune = [];
      for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        for (let x = 1; x < width - 1; x++) {
          const i = row + x;
          if (!skeleton[i]) continue;
          let nbCount = 0, onlyNb = -1;
          for (let k = 0; k < 8; k++) if (skeleton[i + offsets[k]]) { nbCount++; onlyNb = i + offsets[k]; }
          if (nbCount === 1) {
            let jDeg = 0;
            for (let k = 0; k < 8; k++) if (skeleton[onlyNb + offsets[k]]) jDeg++;
            if (jDeg >= 3) prune.push(i);
          }
        }
      }
      for (const p of prune) skeleton[p] = 0;
    }

    // Trace 8-connected skeleton chains
    const visited = new Uint8Array(size);
    const neighborCount = (idx) => {
      let count = 0;
      for (let k = 0; k < 8; k++) {
        const nb = idx + offsets[k];
        if (nb >= 0 && nb < size && skeleton[nb] && !visited[nb]) count++;
      }
      return count;
    };

    const traceFrom = (startIdx) => {
      const chain = [];
      let cur = startIdx, prevDx = 0, prevDy = 0, strSum = 0;
      while (cur !== -1) {
        visited[cur] = 1;
        const y = Math.floor(cur / width), x = cur - y * width;
        chain.push([x + 0.5, y + 0.5]);
        strSum += Math.max(dog[cur], cNms[cur] * 0.12);
        let best = -1, bestScore = -Infinity;
        for (let k = 0; k < 8; k++) {
          const nb = cur + offsets[k];
          if (nb < 0 || nb >= size || !skeleton[nb] || visited[nb]) continue;
          const ny = Math.floor(nb / width), nx = nb - ny * width;
          const dx = nx - x, dy = ny - y;
          const dist = (dx !== 0 && dy !== 0) ? 1.414 : 1;
          const dot = prevDx === 0 && prevDy === 0 ? 0 : (dx * prevDx + dy * prevDy) / dist;
          const score = dot * 3.5 - dist;
          if (score > bestScore) { bestScore = score; best = nb; }
        }
        if (best !== -1) {
          const ny = Math.floor(best / width), nx = best - ny * width;
          prevDx = nx - x; prevDy = ny - y;
        }
        cur = best;
      }
      return { points: chain, meanStr: chain.length ? strSum / chain.length : 0 };
    };

    const rawChains = [];
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < size; i++) {
        if (!skeleton[i] || visited[i]) continue;
        if (pass === 0 && neighborCount(i) !== 1) continue;
        const traced = traceFrom(i);
        if (traced.points.length >= 4) rawChains.push(traced);
      }
    }

    // Stitch nearby smoothly-aligned open chains into long unbroken strokes
    const openChains = [];
    const closedChains = [];
    for (const item of rawChains) {
      const pts = item.points;
      const isClosed = pts.length >= 8 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 4.5;
      if (isClosed) closedChains.push(item);
      else openChains.push({ points: pts.slice(), meanStr: item.meanStr });
    }

    const endTangent = (pts, atEnd) => {
      const n = pts.length, span = Math.min(5, n - 1);
      const a = atEnd ? pts[n - 1 - span] : pts[span];
      const b = atEnd ? pts[n - 1] : pts[0];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
      return [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
    };

    let merged = true;
    while (merged) {
      merged = false;
      let bestA = -1, bestB = -1, bestFlipA = false, bestFlipB = false, bestCost = Infinity;
      for (let i = 0; i < openChains.length; i++) {
        const pa = openChains[i].points;
        for (let j = i + 1; j < openChains.length; j++) {
          const pb = openChains[j].points;
          const combos = [
            [false, false, pa[pa.length - 1], pb[0], endTangent(pa, true), endTangent(pb, false)],
            [false, true,  pa[pa.length - 1], pb[pb.length - 1], endTangent(pa, true), endTangent(pb, true)],
            [true,  false, pa[0], pb[0], endTangent(pa, false), endTangent(pb, false)],
            [true,  true,  pa[0], pb[pb.length - 1], endTangent(pa, false), endTangent(pb, true)]
          ];
          for (const [flipA, flipB, eA, eB, tA, tB] of combos) {
            const dx = eB[0] - eA[0], dy = eB[1] - eA[1];
            const dist = Math.hypot(dx, dy);
            if (dist > 10) continue;
            let align = 1;
            if (dist > 1e-3) {
              const ux = dx / dist, uy = dy / dist;
              align = Math.min(tA[0] * ux + tA[1] * uy, -(tB[0] * ux + tB[1] * uy));
            }
            if (dist > 4 && align < 0.35) continue;
            const cost = dist - align * 2.5;
            if (cost < bestCost) {
              bestCost = cost; bestA = i; bestB = j; bestFlipA = flipA; bestFlipB = flipB;
            }
          }
        }
      }
      if (bestA !== -1) {
        let pa = openChains[bestA].points, pb = openChains[bestB].points;
        if (bestFlipA) pa = pa.slice().reverse();
        if (bestFlipB) pb = pb.slice().reverse();
        const combinedStr = (openChains[bestA].meanStr * pa.length + openChains[bestB].meanStr * pb.length) / (pa.length + pb.length);
        openChains[bestA] = { points: [...pa, ...pb], meanStr: combinedStr };
        openChains.splice(bestB, 1);
        merged = true;
      }
    }

    const finalChains = [...closedChains.map(c => ({ ...c, closed: true }))];
    for (const item of openChains) {
      const pts = item.points;
      const closed = pts.length >= 10 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 6;
      finalChains.push({ points: pts, meanStr: item.meanStr, closed });
    }

    const results = [...dotLoops];
    for (const { points, meanStr, closed } of finalChains) {
      const len = polylineLength(points, closed);
      if (len < 7) continue;
      if (len < 13 && meanStr < 18) continue;
      // Corner-preserving smooth + gentle RDP keeps sharp feather tips, beaks, claws, and spikes 100% crisp!
      const smoothed = smoothPreserveCorners(points, closed, 3, 0.55);
      const simplified = rdpSimplify(smoothed, len < 24 ? 0.55 : 0.8);
      if (simplified.length >= 2) {
        results.push({
          points: simplified,
          closed,
          length: len,
          score: (len + (closed ? 14 : 0)) * (0.5 + meanStr / 25)
        });
      }
    }

    results.sort((a, b) => b.score - a.score);
    const budget = outerPerimeter * 3.2;
    const kept = [];
    let used = 0;
    for (const item of results) {
      if (kept.length >= 70 || (used + item.length > budget && kept.length >= 14)) break;
      kept.push({ points: item.points, closed: item.closed, length: item.length });
      used += item.length;
    }
    return kept;
  }

  // Smoothly extend dangling open stroke endpoints onto nearby outer contours (within ~5.5px)
  // ONLY when the endpoint points roughly toward the contour so lines never kink sideways!
  function snapEndpointsToContours(outerContours, internalChains) {
    const SNAP_OUTER = 5.5;
    const SNAP_INNER = 4.5;

    const nearestAligned = (pt, tangent, targets, maxDist) => {
      let best = null;
      let bestSq = maxDist * maxDist;
      for (const target of targets) {
        const pts = target.points;
        for (let i = 0; i < pts.length; i++) {
          const dx = pts[i][0] - pt[0], dy = pts[i][1] - pt[1];
          const dSq = dx * dx + dy * dy;
          if (dSq >= bestSq || dSq < 0.36) continue;
          const d = Math.sqrt(dSq);
          if (d > 2.5 && (dx * tangent[0] + dy * tangent[1]) / d < 0.25) continue;
          bestSq = dSq;
          best = pts[i];
        }
      }
      return best;
    };

    for (let idx = 0; idx < internalChains.length; idx++) {
      const chain = internalChains[idx];
      if (chain.closed || chain.points.length < 2) continue;
      const others = internalChains.filter((_, j) => j !== idx);
      for (const isEnd of [false, true]) {
        const n = chain.points.length;
        const pt = isEnd ? chain.points[n - 1] : chain.points[0];
        const prev = isEnd ? chain.points[Math.max(0, n - 3)] : chain.points[Math.min(n - 1, 2)];
        const tLen = Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) || 1;
        const tangent = [(pt[0] - prev[0]) / tLen, (pt[1] - prev[1]) / tLen];
        const target = nearestAligned(pt, tangent, outerContours, SNAP_OUTER) ||
                       nearestAligned(pt, tangent, others, SNAP_INNER);
        if (target) {
          if (isEnd) chain.points.push([target[0], target[1]]);
          else chain.points.unshift([target[0], target[1]]);
        }
      }
    }
  }

  // Build smooth vector components connected cleanly in nearest-neighbor TSP order,
  // using constant-speed arc-length parameterization (no velocity jumps = zero Gibbs wiggle!).
  function buildContinuousWalk(outerContours, internalChains) {
    if (!outerContours.length) return { samples: [], runs: { firstDown: true, edges: [] } };

    const SNAP_DIST = 5.5;

    // Rotate primary outer silhouette so the walk begins cleanly at the topmost vertex.
    const primary = outerContours[0].points.slice();
    let topIdx = 0;
    for (let i = 1; i < primary.length; i++) {
      if (primary[i][1] < primary[topIdx][1] || (primary[i][1] === primary[topIdx][1] && primary[i][0] < primary[topIdx][0])) {
        topIdx = i;
      }
    }
    const primaryWalk = [...primary.slice(topIdx), ...primary.slice(0, topIdx)];

    // Keep open strokes as standalone clean segments unless they directly touch a closed loop endpoint,
    // avoiding unnecessary 180-degree hairpin retraces that cause Fourier ringing.
    const components = [
      { points: primaryWalk, closed: true },
      ...outerContours.slice(1).map(c => ({ points: c.points.slice(), closed: true })),
      ...internalChains.map(c => ({ points: c.points.slice(), closed: c.closed }))
    ];

    // Order all components via nearest-neighbor TSP starting from the primary silhouette
    const ordered = [components.shift()];
    while (components.length) {
      const prev = ordered[ordered.length - 1];
      const curEnd = prev.closed ? prev.points[0] : prev.points[prev.points.length - 1];
      let bestIdx = 0;
      let bestDistSq = Infinity;
      let bestFlip = false;
      let bestRotate = 0;

      for (let i = 0; i < components.length; i++) {
        const cand = components[i];
        const pts = cand.points;
        if (cand.closed) {
          const step = Math.max(1, Math.floor(pts.length / 32));
          for (let j = 0; j < pts.length; j += step) {
            const d = (pts[j][0] - curEnd[0]) ** 2 + (pts[j][1] - curEnd[1]) ** 2;
            if (d < bestDistSq) {
              bestDistSq = d;
              bestIdx = i;
              bestRotate = j;
              bestFlip = false;
            }
          }
        } else {
          const dStart = (pts[0][0] - curEnd[0]) ** 2 + (pts[0][1] - curEnd[1]) ** 2;
          const dEnd = (pts[pts.length - 1][0] - curEnd[0]) ** 2 + (pts[pts.length - 1][1] - curEnd[1]) ** 2;
          if (dStart < bestDistSq) {
            bestDistSq = dStart;
            bestIdx = i;
            bestFlip = false;
            bestRotate = 0;
          }
          if (dEnd < bestDistSq) {
            bestDistSq = dEnd;
            bestIdx = i;
            bestFlip = true;
            bestRotate = 0;
          }
        }
      }

      const nextComp = components.splice(bestIdx, 1)[0];
      if (nextComp.closed && bestRotate > 0) {
        nextComp.points = [...nextComp.points.slice(bestRotate), ...nextComp.points.slice(0, bestRotate)];
      } else if (!nextComp.closed && bestFlip) {
        nextComp.points.reverse();
      }
      ordered.push(nextComp);
    }

    // Build constant-speed parameterized closed path (uniform arc-length speed everywhere = zero Gibbs ripples!)
    const segments = [];
    let totalLen = 0;
    const pushSeg = (a, b, down) => {
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1e-4) return;
      segments.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], start: totalLen, len, down });
      totalLen += len;
    };

    let firstPt = null;
    let lastPt = null;
    for (const comp of ordered) {
      const pts = comp.points;
      if (pts.length < 2) continue;
      if (!firstPt) firstPt = pts[0];
      if (lastPt) {
        const gap = Math.hypot(pts[0][0] - lastPt[0], pts[0][1] - lastPt[1]);
        if (gap > 1e-3) pushSeg(lastPt, pts[0], gap <= SNAP_DIST);
      }
      for (let i = 1; i < pts.length; i++) {
        pushSeg(pts[i - 1], pts[i], true);
      }
      if (comp.closed) {
        pushSeg(pts[pts.length - 1], pts[0], true);
        lastPt = pts[0];
      } else {
        lastPt = pts[pts.length - 1];
      }
    }

    if (firstPt && lastPt) {
      const closingGap = Math.hypot(firstPt[0] - lastPt[0], firstPt[1] - lastPt[1]);
      if (closingGap > 1e-3) pushSeg(lastPt, firstPt, closingGap <= SNAP_DIST);
    }

    if (!segments.length || totalLen <= 0) return { samples: [], runs: { firstDown: true, edges: [] } };

    const firstDown = segments[0].down;
    const edges = [];
    let prevDown = firstDown;
    for (let i = 1; i < segments.length; i++) {
      if (segments[i].down !== prevDown) {
        edges.push(roundNum(segments[i].start / totalLen, 5));
        prevDown = segments[i].down;
      }
    }

    // Uniform arc-length resampling to FFT_SAMPLES points
    const samples = new Array(FFT_SAMPLES);
    let segIdx = 0;
    for (let i = 0; i < FFT_SAMPLES; i++) {
      const target = (i / FFT_SAMPLES) * totalLen;
      while (segIdx < segments.length - 1 && segments[segIdx].start + segments[segIdx].len < target) {
        segIdx++;
      }
      const seg = segments[segIdx];
      const frac = seg.len > 0 ? Math.max(0, Math.min(1, (target - seg.start) / seg.len)) : 0;
      samples[i] = [
        seg.ax + (seg.bx - seg.ax) * frac,
        seg.ay + (seg.by - seg.ay) * frac
      ];
    }

    return { samples, runs: { firstDown, edges } };
  }

  function buildLineDataFromSamples(samples, runs) {
    if (samples.length !== FFT_SAMPLES) return null;

    // Normalize coordinates to centered [-0.82, 0.82] square preserving aspect ratio
    let sMinX = Infinity, sMaxX = -Infinity, sMinY = Infinity, sMaxY = -Infinity;
    for (let i = 0; i < FFT_SAMPLES; i++) {
      const [px, py] = samples[i];
      if (px < sMinX) sMinX = px;
      if (px > sMaxX) sMaxX = px;
      if (py < sMinY) sMinY = py;
      if (py > sMaxY) sMaxY = py;
    }
    const cx = (sMinX + sMaxX) / 2;
    const cy = (sMinY + sMaxY) / 2;
    const halfSpan = Math.max(sMaxX - sMinX, sMaxY - sMinY) / 2 || 1;
    const normScale = 0.82 / halfSpan;

    const re = new Float64Array(FFT_SAMPLES);
    const im = new Float64Array(FFT_SAMPLES);
    for (let i = 0; i < FFT_SAMPLES; i++) {
      re[i] = (samples[i][0] - cx) * normScale;
      im[i] = (samples[i][1] - cy) * normScale;
    }

    fft(re, im, -1);

    const invM = 1 / FFT_SAMPLES;
    const anchor = [roundNum(re[0] * invM, 4), roundNum(im[0] * invM, 4)];
    const terms = [];
    let totalEnergy = 0;
    const half = FFT_SAMPLES >> 1;
    for (let m = 1; m < FFT_SAMPLES; m++) {
      const k = m <= half ? m : m - FFT_SAMPLES;
      const cr = re[m] * invM;
      const ci = im[m] * invM;
      const energy = cr * cr + ci * ci;
      totalEnergy += energy;
      terms.push({ k, re: cr, im: ci, energy });
    }
    if (totalEnergy <= 1e-12) return null;

    terms.sort((a, b) => b.energy - a.energy);

    // Cumulative error curve
    const errors = new Float64Array(terms.length + 1);
    errors[0] = 100;
    let cumEnergy = 0;
    for (let i = 0; i < terms.length; i++) {
      cumEnergy += terms[i].energy;
      const residual = Math.max(0, 1 - cumEnergy / totalEnergy);
      errors[i + 1] = 100 * Math.sqrt(residual);
    }

    // Choose finale N reaching at least 99.9% accuracy (error <= 0.1%)
    const maxFinaleN = Math.min(terms.length, MAX_FINALE_HARMONICS);
    let finaleN = maxFinaleN;
    for (let n = 12; n <= maxFinaleN; n++) {
      if (errors[n] <= FINALE_ERROR) {
        finaleN = n;
        break;
      }
    }
    finaleN = Math.min(terms.length, Math.max(30, finaleN));

    // Choose 5 progressive stage N values closest to ~75%, 80%, 85%, 90%, 95% accuracy, strictly increasing
    const stepNs = [];
    let prevN = 0;
    for (let s = 0; s < 5; s++) {
      const targetErr = TARGET_ERRORS[s];
      const minN = s === 0 ? 2 : prevN + 1;
      const maxN = finaleN - (5 - s);
      let chosen = Math.min(maxN, minN);
      let bestDiff = Math.abs(errors[chosen] - targetErr);
      for (let n = minN; n <= maxN; n++) {
        const diff = Math.abs(errors[n] - targetErr);
        if (diff <= bestDiff) {
          bestDiff = diff;
          chosen = n;
        }
        if (errors[n] <= targetErr) break;
      }
      stepNs.push(chosen);
      prevN = chosen;
    }

    const steps = stepNs.map((n, index) => {
      const err = roundNum(errors[n], 2);
      const accuracy = roundNum(Math.max(0, Math.min(100, 100 - err)), 2);
      return {
        n,
        error: err,
        accuracy,
        grow: STAGE_TIMINGS[index].grow,
        draw: STAGE_TIMINGS[index].draw,
        hold: STAGE_TIMINGS[index].hold
      };
    });

    const finaleErr = roundNum(errors[finaleN], 2);
    const finale = {
      n: finaleN,
      error: finaleErr,
      accuracy: roundNum(Math.max(0, Math.min(100, 100 - finaleErr)), 2),
      grow: FINALE_TIMING.grow,
      draw: FINALE_TIMING.draw,
      fade: FINALE_TIMING.fade
    };

    const harmonics = terms.slice(0, finaleN).map(t => [t.k, roundNum(t.re, 4), roundNum(t.im, 4)]);
    return { anchor, harmonics, steps, finale, runs };
  }

  function buildLineData(image) {
    if (!image || !image.naturalWidth || !image.naturalHeight) return null;

    // Draw sprite onto temp canvas to find opaque bounds
    const raw = document.createElement("canvas");
    raw.width = image.naturalWidth;
    raw.height = image.naturalHeight;
    const rawCtx = raw.getContext("2d", { willReadFrequently: true });
    rawCtx.drawImage(image, 0, 0);
    const rawPixels = rawCtx.getImageData(0, 0, raw.width, raw.height);
    const { data: rd, width: rw, height: rh } = rawPixels;

    let minX = rw, minY = rh, maxX = 0, maxY = 0;
    for (let y = 0; y < rh; y++) {
      for (let x = 0; x < rw; x++) {
        if (rd[(y * rw + x) * 4 + 3] >= 128) {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x + 1 > maxX) maxX = x + 1;
          if (y + 1 > maxY) maxY = y + 1;
        }
      }
    }
    if (maxX <= minX || maxY <= minY) return null;

    // Fit tightly cropped sprite into ANALYSIS_SIZE x ANALYSIS_SIZE with padding
    const S = ANALYSIS_SIZE;
    const canvas = document.createElement("canvas");
    canvas.width = S;
    canvas.height = S;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const pad = Math.round(S * 0.08);
    const box = S - pad * 2;
    const bw = maxX - minX;
    const bh = maxY - minY;
    const scale = Math.min(box / bw, box / bh);
    const dw = bw * scale;
    const dh = bh * scale;
    const dx = (S - dw) / 2;
    const dy = (S - dh) / 2;
    ctx.drawImage(image, minX, minY, bw, bh, dx, dy, dw, dh);

    const imgData = ctx.getImageData(0, 0, S, S);
    const alphaRaw = new Float32Array(S * S);
    const mask = new Uint8Array(S * S);
    for (let i = 0; i < S * S; i++) {
      const a = imgData.data[i * 4 + 3];
      alphaRaw[i] = a;
      if (a >= 120) mask[i] = 1;
    }

    // Sub-pixel smooth alpha contour extraction (eliminates raster pixel staircasing)
    const alphaSmooth = blurField3x3(alphaRaw, S, S);
    const rawSilhouettes = extractIsoContours(alphaSmooth, S, S, 127.5);
    if (!rawSilhouettes.length) return null;

    const primaryPerim = polylineLength(rawSilhouettes[0], true);
    const outerContours = [];
    for (let i = 0; i < rawSilhouettes.length; i++) {
      const perim = polylineLength(rawSilhouettes[i], true);
      if (i > 0 && perim < Math.max(24, primaryPerim * 0.04)) continue;
      const smoothed = smoothPreserveCorners(rawSilhouettes[i], true, 2, 0.55);
      const vectorLoop = rdpSimplify(smoothed, 0.75);
      if (vectorLoop.length >= 4) outerContours.push({ points: vectorLoop, closed: true });
    }
    if (!outerContours.length) return null;

    const internalEdges = extractInternalEdges(imgData, alphaSmooth, mask, primaryPerim);
    snapEndpointsToContours(outerContours, internalEdges);
    const { samples, runs } = buildContinuousWalk(outerContours, internalEdges);
    return buildLineDataFromSamples(samples, runs);
  }

  function animationSchedule(lineData) {
    const stages = [];
    let cursor = 0;
    for (let i = 0; i < lineData.steps.length; i++) {
      const step = lineData.steps[i];
      const hold = i < lineData.steps.length - 1 ? (step.hold ?? 0.8) : 0;
      const duration = step.grow + step.draw + hold;
      stages.push({ index: i, start: cursor, growEnd: cursor + step.grow, drawEnd: cursor + step.grow + step.draw, end: cursor + duration, duration });
      cursor += duration;
    }
    const decayStart = stages.length >= 2 ? stages[1].start + stages[1].duration / 2 : cursor / 2;
    return { stages, totalDuration: cursor, decayStart };
  }

  function precomputeCurve(lineData, n) {
    const re = new Float64Array(DRAW_SAMPLES);
    const im = new Float64Array(DRAW_SAMPLES);
    re[0] = lineData.anchor[0];
    im[0] = lineData.anchor[1];
    const limit = Math.min(n, lineData.harmonics.length);
    for (let i = 0; i < limit; i++) {
      const [k, hr, hi] = lineData.harmonics[i];
      const bin = ((k % DRAW_SAMPLES) + DRAW_SAMPLES) % DRAW_SAMPLES;
      re[bin] += hr;
      im[bin] += hi;
    }
    fft(re, im, 1);
    return { re, im };
  }

  function themePalette() {
    const dark = document.documentElement.dataset.theme === "dark";
    if (dark) {
      return {
        bg: "#111827",
        border: "#1F2937",
        circles: "#22D3EE",
        circleBoost: 1.0,
        arms: "#E5E7EB",
        armAlpha: 0.45,
        pen: "#FFFFFF",
        trail: "#60A5FA",
        glowAlpha: 0.18
      };
    }
    return {
      bg: "#FAF9F6",
      border: "#D6DDE6",
      circles: "#0E7490",
      circleBoost: 1.6,
      arms: "#374151",
      armAlpha: 0.45,
      pen: "#1F2937",
      trail: "#1D4ED8",
      glowAlpha: 0.12
    };
  }

  function addBezierCircle(ctx, cx, cy, r) {
    const kr = r * BEZIER_K;
    ctx.moveTo(cx + r, cy);
    ctx.bezierCurveTo(cx + r, cy + kr, cx + kr, cy + r, cx, cy + r);
    ctx.bezierCurveTo(cx - kr, cy + r, cx - r, cy + kr, cx - r, cy);
    ctx.bezierCurveTo(cx - r, cy - kr, cx - kr, cy - r, cx, cy - r);
    ctx.bezierCurveTo(cx + kr, cy - r, cx + r, cy - kr, cx + r, cy);
  }

  function createLinePlayer(container, lineData, options = {}) {
    const continuous = Boolean(options.continuous);
    const schedule = animationSchedule(lineData);
    const curveCache = new Map();
    const getCurve = (n) => {
      if (!curveCache.has(n)) curveCache.set(n, precomputeCurve(lineData, n));
      return curveCache.get(n);
    };

    // Build DOM shell
    container.innerHTML = `
      <div class="line-stage">
        <div class="line-hud">
          <span class="line-metric">N = <strong class="line-n">0</strong></span>
          <span class="line-badge hide"></span>
          <span class="line-metric">Accuracy <strong class="line-acc">0.0%</strong></span>
        </div>
        <div class="line-canvas-wrap">
          <canvas class="line-canvas" aria-label="Fourier epicycle Pokemon drawing"></canvas>
        </div>
        <div class="line-pips" role="group" aria-label="Stage progress">
          ${Array.from({ length: 5 }, (_, i) => `<span class="line-pip" data-pip="${i}" title="Round ${i + 1}"></span>`).join("")}
        </div>
      </div>`;

    const nLabel = container.querySelector(".line-n");
    const accLabel = container.querySelector(".line-acc");
    const badgeLabel = container.querySelector(".line-badge");
    const canvasWrap = container.querySelector(".line-canvas-wrap");
    const canvas = container.querySelector(".line-canvas");
    const pipNodes = [...container.querySelectorAll(".line-pip")];
    const ctx = canvas.getContext("2d", { alpha: false });

    let cssSize = 420;
    let dpr = 1;
    function resize() {
      const rect = canvasWrap.getBoundingClientRect();
      const side = Math.max(120, Math.round(rect.width || 320));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (side !== cssSize || canvas.width !== Math.round(side * dpr)) {
        cssSize = side;
        canvas.width = Math.round(side * dpr);
        canvas.height = Math.round(side * dpr);
        return true;
      }
      return false;
    }
    resize();

    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => {
      if (resize() && !destroyed && rafId === null) renderFrame(performance.now());
    }) : null;
    resizeObserver?.observe(canvasWrap);

    let destroyed = false;
    let rafId = null;

    // Step-mode state
    let mode = continuous ? "animation" : "step";
    let animStartMs = options.startMs ?? performance.now();
    let animCompletedNotified = false;
    let lastNotifiedStage = -1;

    let stepIndex = 0;
    let prevN = 0;
    let targetN = lineData.steps[0].n;
    let prevAcc = 0;
    let targetAcc = lineData.steps[0].accuracy;
    let prevCurve = null;
    let phase = "grow"; // "grow" | "draw" | "wait" | "finale-grow" | "finale-draw" | "finale-fade" | "finale-done"
    let phaseStart = performance.now();

    function updateBadge(text) {
      if (!text) {
        badgeLabel.classList.add("hide");
        return;
      }
      if (badgeLabel.textContent !== text) badgeLabel.textContent = text;
      badgeLabel.classList.remove("hide");
    }

    function setPips(states, currentIdx) {
      for (let i = 0; i < 5; i++) {
        const state = states?.[i] || (i === currentIdx ? "current" : "todo");
        pipNodes[i].dataset.state = state;
      }
    }

    function computePose(n, tau, growPrevN, growProgress) {
      const half = cssSize * 0.5;
      let x = half + lineData.anchor[0] * half;
      let y = half + lineData.anchor[1] * half;
      const joints = [{ x, y, r: 0 }];
      const newCount = Math.max(1, n - growPrevN);
      const limit = Math.min(n, lineData.harmonics.length);
      for (let i = 0; i < limit; i++) {
        let weight = 1;
        if (growProgress < 1 && i >= growPrevN) {
          const idx = i - growPrevN;
          const onset = 0.2 + 0.5 * Math.pow(idx / newCount, 0.6);
          weight = smoothstep((growProgress - onset) / 0.18);
        }
        if (weight <= 0) continue;
        const [k, hr, hi] = lineData.harmonics[i];
        const ang = TWO_PI * k * tau;
        const cos = Math.cos(ang);
        const sin = Math.sin(ang);
        const dx = (hr * cos - hi * sin) * half * weight;
        const dy = (hr * sin + hi * cos) * half * weight;
        const r = Math.hypot(dx, dy);
        joints[joints.length - 1].r = r;
        x += dx;
        y += dy;
        joints.push({ x, y, r: 0 });
      }
      return { joints, penX: x, penY: y };
    }

    function drawTrail(curve, maxTau, palette, alphaScale = 1, glowOverride, tip) {
      if (!curve || maxTau <= 0 || alphaScale <= 0.004) return;
      const half = cssSize * 0.5;
      const k = cssSize / 520;
      const maxIndex = Math.min(DRAW_SAMPLES, Math.floor(maxTau * DRAW_SAMPLES));
      if (maxIndex < 1) return;

      const { re, im } = curve;
      const edges = lineData.runs?.edges || [];
      let down = lineData.runs?.firstDown !== false;
      let edgePos = 0;
      const downRuns = [];
      const upRuns = [];
      let runStart = 0;

      while (runStart < maxIndex) {
        let nextBoundary = maxIndex;
        if (edgePos < edges.length) {
          const idx = Math.floor(edges[edgePos] * DRAW_SAMPLES);
          if (idx <= runStart) {
            down = !down;
            edgePos++;
            continue;
          }
          if (idx < nextBoundary) nextBoundary = idx;
        }
        if (nextBoundary > runStart) {
          (down ? downRuns : upRuns).push([runStart, nextBoundary]);
        }
        runStart = nextBoundary;
        if (edgePos < edges.length && Math.floor(edges[edgePos] * DRAW_SAMPLES) === runStart) {
          down = !down;
          edgePos++;
        }
      }

      const traceRuns = (runs, attachTip) => {
        ctx.beginPath();
        for (let r = 0; r < runs.length; r++) {
          const [start, end] = runs[r];
          const firstIdx = start % DRAW_SAMPLES;
          ctx.moveTo(half + re[firstIdx] * half, half + im[firstIdx] * half);
          for (let i = start + 1; i <= end; i++) {
            const idx = i % DRAW_SAMPLES;
            ctx.lineTo(half + re[idx] * half, half + im[idx] * half);
          }
          if (attachTip && tip && r === runs.length - 1 && end === maxIndex && maxTau < 1) {
            ctx.lineTo(tip.x, tip.y);
          }
        }
      };

      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Pen-down contours (glow + crisp core); pen-up jumps between floating features stay clean (no stray lines)
      if (downRuns.length) {
        traceRuns(downRuns, true);
        ctx.strokeStyle = palette.trail;
        ctx.lineWidth = Math.max(3.5, 8.5 * k);
        ctx.globalAlpha = (glowOverride ?? palette.glowAlpha) * alphaScale;
        ctx.stroke();

        ctx.lineWidth = Math.max(1.6, 2.2 * k);
        ctx.globalAlpha = alphaScale;
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    function drawMechanism(pose, palette, alphaScale = 1) {
      if (alphaScale <= 0.004 || !pose.joints.length) return;
      const k = cssSize / 520;
      const bins = [[], [], []];
      const tBig = 28 * k;
      const tMed = 6 * k;
      const tMin = 1 * k;

      for (let i = 0; i < pose.joints.length - 1; i++) {
        const j = pose.joints[i];
        if (j.r >= tBig) bins[0].push(j);
        else if (j.r >= tMed) bins[1].push(j);
        else if (j.r >= tMin) bins[2].push(j);
      }

      const alphas = [0.28, 0.13, 0.06];
      ctx.strokeStyle = palette.circles;
      ctx.lineWidth = Math.max(0.8, 1.1 * k);
      for (let b = 0; b < 3; b++) {
        if (!bins[b].length) continue;
        ctx.beginPath();
        for (let i = 0; i < bins[b].length; i++) {
          addBezierCircle(ctx, bins[b][i].x, bins[b][i].y, bins[b][i].r);
        }
        ctx.globalAlpha = Math.min(1, alphas[b] * palette.circleBoost * alphaScale);
        ctx.stroke();
      }

      // Rotating vector arms
      ctx.beginPath();
      let lastX = pose.joints[0].x;
      let lastY = pose.joints[0].y;
      ctx.moveTo(lastX, lastY);
      const minStep = 0.75 * k;
      for (let i = 1; i < pose.joints.length; i++) {
        const j = pose.joints[i];
        if (i === pose.joints.length - 1 || Math.hypot(j.x - lastX, j.y - lastY) >= minStep) {
          ctx.lineTo(j.x, j.y);
          lastX = j.x;
          lastY = j.y;
        }
      }
      ctx.strokeStyle = palette.arms;
      ctx.lineWidth = Math.max(0.9, 1.25 * k);
      ctx.globalAlpha = palette.armAlpha * alphaScale;
      ctx.stroke();

      // Pen tip dot
      ctx.fillStyle = palette.pen;
      ctx.beginPath();
      ctx.arc(pose.penX, pose.penY, Math.max(4, 9 * k), 0, TWO_PI);
      ctx.globalAlpha = 0.2 * alphaScale;
      ctx.fill();

      ctx.beginPath();
      ctx.arc(pose.penX, pose.penY, Math.max(2.2, 3.8 * k), 0, TWO_PI);
      ctx.globalAlpha = alphaScale;
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    function renderFrame(now) {
      if (destroyed) return;
      resize();
      const palette = themePalette();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = palette.bg;
      ctx.fillRect(0, 0, cssSize, cssSize);

      let displayN = targetN;
      let displayAcc = targetAcc;
      let mechAlpha = 1;
      let glowOverride;
      let drawN = targetN;
      let drawTau = 1;
      let growPrev = prevN;
      let growProg = 1;
      let oldCurve = null;
      let oldAlpha = 0;

      if (mode === "animation") {
        const elapsed = Math.max(0, (now - animStartMs) / 1000);
        if (options.onTick) options.onTick(elapsed, schedule);
        let stageInfo = schedule.stages[schedule.stages.length - 1];
        for (let i = 0; i < schedule.stages.length; i++) {
          if (elapsed < schedule.stages[i].end) {
            stageInfo = schedule.stages[i];
            break;
          }
        }
        const idx = stageInfo.index;
        const step = lineData.steps[idx];
        const prevStep = idx > 0 ? lineData.steps[idx - 1] : null;
        if (idx !== lastNotifiedStage) {
          lastNotifiedStage = idx;
          if (!options.customPips) {
            setPips(Array.from({ length: 5 }, (_, i) => i < idx ? "played" : i === idx ? "current" : "todo"), idx);
          }
          options.onStageChange?.(idx);
        }

        if (elapsed < stageInfo.growEnd) {
          const g = step.grow > 0 ? (elapsed - stageInfo.start) / step.grow : 1;
          growPrev = prevStep ? prevStep.n : 0;
          growProg = Math.max(0, Math.min(1, g));
          drawN = step.n;
          drawTau = 0;
          displayN = Math.round(growPrev + (step.n - growPrev) * smoothstep(growProg));
          displayAcc = (prevStep ? prevStep.accuracy : 0) + (step.accuracy - (prevStep ? prevStep.accuracy : 0)) * smoothstep(growProg);
          if (prevStep && g < 0.45) {
            oldCurve = getCurve(prevStep.n);
            oldAlpha = 1 - g / 0.45;
          }
        } else if (elapsed < stageInfo.drawEnd) {
          const d = step.draw > 0 ? (elapsed - stageInfo.growEnd) / step.draw : 1;
          drawN = step.n;
          drawTau = Math.max(0, Math.min(1, d));
          growPrev = step.n;
          growProg = 1;
          displayN = step.n;
          displayAcc = step.accuracy;
        } else {
          drawN = step.n;
          drawTau = 1;
          growPrev = step.n;
          growProg = 1;
          displayN = step.n;
          displayAcc = step.accuracy;
          if (elapsed >= schedule.totalDuration && !animCompletedNotified) {
            animCompletedNotified = true;
            if (!options.customPips) setPips(["played", "played", "played", "played", "played"], -1);
            options.onComplete?.();
          }
        }
      } else if (mode === "step") {
        const step = lineData.steps[stepIndex];
        const elapsed = (now - phaseStart) / 1000;
        if (phase === "grow") {
          const g = step.grow > 0 ? Math.min(1, elapsed / step.grow) : 1;
          growPrev = prevN;
          growProg = g;
          drawN = targetN;
          drawTau = 0;
          displayN = Math.round(prevN + (targetN - prevN) * smoothstep(g));
          displayAcc = prevAcc + (targetAcc - prevAcc) * smoothstep(g);
          if (prevCurve && g < 0.45) {
            oldCurve = prevCurve;
            oldAlpha = 1 - g / 0.45;
          }
          if (g >= 1) {
            phase = "draw";
            phaseStart = now;
            prevCurve = null;
          }
        } else if (phase === "draw") {
          const d = step.draw > 0 ? Math.min(1, elapsed / step.draw) : 1;
          drawN = targetN;
          drawTau = d;
          growPrev = targetN;
          growProg = 1;
          if (d >= 1) phase = "wait";
        } else {
          drawN = targetN;
          drawTau = 1;
          growPrev = targetN;
          growProg = 1;
        }
      } else if (mode === "finale") {
        const fin = lineData.finale;
        const elapsed = (now - phaseStart) / 1000;
        if (phase === "finale-grow") {
          const g = fin.grow > 0 ? Math.min(1, elapsed / fin.grow) : 1;
          growPrev = prevN;
          growProg = g;
          drawN = fin.n;
          drawTau = 0;
          displayN = Math.round(prevN + (fin.n - prevN) * smoothstep(g));
          displayAcc = prevAcc + (fin.accuracy - prevAcc) * smoothstep(g);
          if (prevCurve && g < 0.45) {
            oldCurve = prevCurve;
            oldAlpha = 1 - g / 0.45;
          }
          if (g >= 1) {
            phase = "finale-draw";
            phaseStart = now;
            prevCurve = null;
          }
        } else if (phase === "finale-draw") {
          const d = fin.draw > 0 ? Math.min(1, elapsed / fin.draw) : 1;
          drawN = fin.n;
          drawTau = d;
          growPrev = fin.n;
          growProg = 1;
          displayN = fin.n;
          displayAcc = fin.accuracy;
          if (d >= 1) {
            phase = "finale-fade";
            phaseStart = now;
          }
        } else if (phase === "finale-fade") {
          const f = fin.fade > 0 ? Math.min(1, elapsed / fin.fade) : 1;
          drawN = fin.n;
          drawTau = 1;
          growPrev = fin.n;
          growProg = 1;
          displayN = fin.n;
          displayAcc = fin.accuracy;
          mechAlpha = Math.max(0, 1 - f / 0.65);
          const pulse = Math.sin(Math.PI * f);
          glowOverride = palette.glowAlpha + 0.2 * pulse;
          if (f >= 1) phase = "finale-done";
        } else {
          drawN = fin.n;
          drawTau = 1;
          growPrev = fin.n;
          growProg = 1;
          displayN = fin.n;
          displayAcc = fin.accuracy;
          mechAlpha = 0;
        }
      }

      if (nLabel.textContent !== String(displayN)) nLabel.textContent = String(displayN);
      const accText = `${displayAcc.toFixed(1)}%`;
      if (accLabel.textContent !== accText) accLabel.textContent = accText;

      const pose = computePose(drawN, drawTau, growPrev, growProg);
      if (mechAlpha > 0) drawMechanism(pose, palette, mechAlpha);
      if (oldCurve && oldAlpha > 0) drawTrail(oldCurve, 1, palette, oldAlpha);
      if (drawTau > 0) drawTrail(getCurve(drawN), drawTau, palette, 1, glowOverride, { x: pose.penX, y: pose.penY });
      // Draw pen dot on top of trail
      if (mechAlpha > 0) {
        const k = cssSize / 520;
        ctx.fillStyle = palette.pen;
        ctx.beginPath();
        ctx.arc(pose.penX, pose.penY, Math.max(2.2, 3.8 * k), 0, TWO_PI);
        ctx.globalAlpha = mechAlpha;
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      if (mode === "finale" && phase === "finale-done") {
        rafId = null;
        return;
      }
      if (mode === "step" && phase === "wait") {
        rafId = null;
        return;
      }
      if (mode === "animation" && animCompletedNotified) {
        rafId = null;
        return;
      }
      rafId = requestAnimationFrame(renderFrame);
    }

    function ensureLoop() {
      if (!destroyed && rafId === null) rafId = requestAnimationFrame(renderFrame);
    }

    const themeObserver = new MutationObserver(() => {
      if (!destroyed && rafId === null) renderFrame(performance.now());
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

    // Initialize display
    if (continuous) {
      setPips(["current", "todo", "todo", "todo", "todo"], 0);
    } else {
      setPips(options.pips, 0);
    }
    ensureLoop();

    return {
      schedule,
      setStep(index, pips) {
        const clamped = Math.max(0, Math.min(4, index));
        if (mode === "step" && clamped === stepIndex) {
          if (pips) setPips(pips, clamped);
          return;
        }
        prevCurve = getCurve(targetN);
        prevN = targetN;
        prevAcc = targetAcc;
        stepIndex = clamped;
        targetN = lineData.steps[clamped].n;
        targetAcc = lineData.steps[clamped].accuracy;
        mode = "step";
        phase = "grow";
        phaseStart = performance.now();
        if (pips) setPips(pips, clamped);
        ensureLoop();
      },
      isStepAnimating() {
        return mode === "step" && phase !== "wait";
      },
      finishStepAnimation() {
        if (mode !== "step" || phase === "wait") return false;
        prevCurve = null;
        prevN = targetN;
        prevAcc = targetAcc;
        phase = "wait";
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        renderFrame(performance.now());
        return true;
      },
      setPips,
      setBadge: updateBadge,
      syncAnimationStart(startMs) {
        animStartMs = startMs;
        if (mode === "animation") ensureLoop();
      },
      playFinale(pips) {
        if (mode === "finale") return;
        const curN = mode === "animation"
          ? lineData.steps[Math.max(0, Math.min(4, lastNotifiedStage))].n
          : targetN;
        const curAcc = mode === "animation"
          ? lineData.steps[Math.max(0, Math.min(4, lastNotifiedStage))].accuracy
          : targetAcc;
        prevCurve = getCurve(curN);
        prevN = curN;
        prevAcc = curAcc;
        targetN = lineData.finale.n;
        targetAcc = lineData.finale.accuracy;
        mode = "finale";
        phase = "finale-grow";
        phaseStart = performance.now();
        if (pips) setPips(pips, -1);
        ensureLoop();
      },
      destroy() {
        destroyed = true;
        if (rafId !== null) cancelAnimationFrame(rafId);
        rafId = null;
        resizeObserver?.disconnect();
        themeObserver.disconnect();
      }
    };
  }

  function validLineData(data) {
    if (!data || typeof data !== "object") return false;
    if (!Array.isArray(data.anchor) || data.anchor.length !== 2 || !data.anchor.every(Number.isFinite)) return false;
    if (!Array.isArray(data.harmonics) || data.harmonics.length < 4 || data.harmonics.length > FFT_SAMPLES) return false;
    if (!data.harmonics.every(h => Array.isArray(h) && h.length === 3 && Number.isInteger(h[0]) && Number.isFinite(h[1]) && Number.isFinite(h[2]))) return false;
    if (!Array.isArray(data.steps) || data.steps.length !== 5) return false;
    for (const s of data.steps) {
      if (!s || !Number.isInteger(s.n) || s.n < 1 || s.n > data.harmonics.length ||
          !Number.isFinite(s.accuracy) || !Number.isFinite(s.grow) || !Number.isFinite(s.draw) ||
          s.grow < 0 || s.grow > 10 || s.draw <= 0 || s.draw > 30) return false;
    }
    const f = data.finale;
    if (!f || !Number.isInteger(f.n) || f.n < 1 || f.n > data.harmonics.length || !Number.isFinite(f.accuracy)) return false;
    if (data.runs && (!Array.isArray(data.runs.edges) || data.runs.edges.length > 400 || !data.runs.edges.every(Number.isFinite))) return false;
    return true;
  }

  const api = {
    buildLineData,
    createLinePlayer,
    animationSchedule,
    validLineData
  };

  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PokedexLine = api;
})(globalThis);
