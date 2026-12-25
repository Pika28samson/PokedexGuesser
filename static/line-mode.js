(function (root) {
  "use strict";

  const ANALYSIS_SIZE = 220;
  const FFT_SAMPLES = 2048;
  const DRAW_SAMPLES = 4096;
  const MAX_FINALE_HARMONICS = FFT_SAMPLES - 1;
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

  function smoothPolyline(points, closed, passes = 1) {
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
        next[i] = [
          0.25 * prev[0] + 0.5 * curr[0] + 0.25 * after[0],
          0.25 * prev[1] + 0.5 * curr[1] + 0.25 * after[1]
        ];
      }
      cur = next;
    }
    return cur;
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

  // Marching squares on binary mask with 1-pixel zero padding.
  // Returns closed contours as arrays of [x, y].
  function extractSilhouetteContours(mask, width, height) {
    const pw = width + 2;
    const ph = height + 2;
    const padded = new Uint8Array(pw * ph);
    for (let y = 0; y < height; y++) {
      padded.set(mask.subarray(y * width, (y + 1) * width), (y + 1) * pw + 1);
    }

    // Store directed edges from quantized midpoint key -> next quantized midpoint key.
    // Quantized coords are 2*x, 2*y (exact integers).
    const stride = pw * 2 + 2;
    const nextMap = new Map();
    const addEdge = (x1, y1, x2, y2) => {
      const k1 = y1 * stride + x1;
      const k2 = y2 * stride + x2;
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
        const tl = padded[row0 + x];
        const tr = padded[row0 + x + 1];
        const br = padded[row1 + x + 1];
        const bl = padded[row1 + x];
        const code = (tl << 3) | (tr << 2) | (br << 1) | bl;
        if (code === 0 || code === 15) continue;
        const lx = 2 * x;
        const mx = lx + 1;
        const rx = lx + 2;
        switch (code) {
          case 1: addEdge(lx, my, mx, by); break;
          case 2: addEdge(mx, by, rx, my); break;
          case 3: addEdge(lx, my, rx, my); break;
          case 4: addEdge(rx, my, mx, ty); break;
          case 5: addEdge(lx, my, mx, by); addEdge(rx, my, mx, ty); break;
          case 6: addEdge(mx, by, mx, ty); break;
          case 7: addEdge(lx, my, mx, ty); break;
          case 8: addEdge(mx, ty, lx, my); break;
          case 9: addEdge(mx, ty, mx, by); break;
          case 10: addEdge(mx, ty, lx, my); addEdge(mx, by, rx, my); break;
          case 11: addEdge(mx, ty, rx, my); break;
          case 12: addEdge(rx, my, lx, my); break;
          case 13: addEdge(rx, my, mx, by); break;
          case 14: addEdge(mx, by, lx, my); break;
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
        const qy = Math.floor(cur / stride);
        const qx = cur - qy * stride;
        loop.push([qx * 0.5 - 1, qy * 0.5 - 1]);
        const next = popNext(cur);
        if (next === undefined || next === startKey) break;
        cur = next;
      }
      if (loop.length >= 6) contours.push(loop);
    }

    contours.sort((a, b) => polylineLength(b, true) - polylineLength(a, true));
    return contours;
  }

  // Extract strong internal line-art edges using color Sobel + dark-outline boost + NMS + hysteresis + 8-neighbor tracing.
  function extractInternalEdges(imageData, mask, outerPerimeter) {
    const { data, width, height } = imageData;
    const size = width * height;

    // Erode opaque mask by 1px so internal edges reach close to the outer silhouette without duplicating it.
    const interior = new Uint8Array(size);
    for (let y = 1; y < height - 1; y++) {
      const row = y * width;
      for (let x = 1; x < width - 1; x++) {
        const i = row + x;
        if (mask[i] && mask[i - 1] && mask[i + 1] && mask[i - width] && mask[i + width]) {
          interior[i] = 1;
        }
      }
    }

    // Precompute luminance for dark ink-line emphasis
    const lum = new Float32Array(size);
    for (let i = 0; i < size; i++) {
      if (!mask[i]) continue;
      const p = i * 4;
      lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
    }

    // 3x3 Color Sobel gradient magnitude + dark-line boost + quantized direction (0..3).
    const mag = new Float32Array(size);
    const dir = new Uint8Array(size);
    for (let y = 1; y < height - 1; y++) {
      for (let x = 1; x < width - 1; x++) {
        const idx = y * width + x;
        if (!interior[idx]) continue;
        let gxSum = 0;
        let gySum = 0;
        let magSq = 0;
        for (let c = 0; c < 3; c++) {
          const p = (dx, dy) => data[((y + dy) * width + (x + dx)) * 4 + c];
          const gx = -p(-1, -1) + p(1, -1) - 2 * p(-1, 0) + 2 * p(1, 0) - p(-1, 1) + p(1, 1);
          const gy = -p(-1, -1) - 2 * p(0, -1) - p(1, -1) + p(-1, 1) + 2 * p(0, 1) + p(1, 1);
          magSq += gx * gx + gy * gy;
          if (c === 0) { gxSum += gx * 0.299; gySum += gy * 0.299; }
          else if (c === 1) { gxSum += gx * 0.587; gySum += gy * 0.587; }
          else { gxSum += gx * 0.114; gySum += gy * 0.114; }
        }
        const nbMean = (lum[idx - width] + lum[idx + width] + lum[idx - 1] + lum[idx + 1]) * 0.25;
        const darkBoost = Math.max(0, nbMean - lum[idx]) * 1.4;
        const m = Math.sqrt(magSq) * 0.57735 + darkBoost;
        mag[idx] = m;
        if (m > 0) {
          let angle = Math.atan2(gySum, gxSum) * (180 / Math.PI);
          if (angle < 0) angle += 180;
          if (angle < 22.5 || angle >= 157.5) dir[idx] = 0;
          else if (angle < 67.5) dir[idx] = 1;
          else if (angle < 112.5) dir[idx] = 2;
          else dir[idx] = 3;
        }
      }
    }

    // Non-maximum suppression
    const nms = new Float32Array(size);
    const nonzero = [];
    for (let y = 2; y < height - 2; y++) {
      for (let x = 2; x < width - 2; x++) {
        const i = y * width + x;
        const m = mag[i];
        if (m < 24) continue;
        let n1 = 0;
        let n2 = 0;
        switch (dir[i]) {
          case 0: n1 = mag[i - 1]; n2 = mag[i + 1]; break;
          case 1: n1 = mag[i - width - 1]; n2 = mag[i + width + 1]; break;
          case 2: n1 = mag[i - width]; n2 = mag[i + width]; break;
          case 3: n1 = mag[i - width + 1]; n2 = mag[i + width - 1]; break;
        }
        if (m >= n1 && m >= n2) {
          nms[i] = m;
          nonzero.push(m);
        }
      }
    }

    if (nonzero.length < 16) return [];
    nonzero.sort((a, b) => a - b);
    const high = Math.max(72, nonzero[Math.floor(nonzero.length * 0.80)]);
    const low = high * 0.45;

    // Hysteresis edge linking
    const edge = new Uint8Array(size);
    const queue = [];
    for (let i = 0; i < size; i++) {
      if (nms[i] >= high) {
        edge[i] = 1;
        queue.push(i);
      }
    }
    const offsets = [-width - 1, -width, -width + 1, -1, 1, width - 1, width, width + 1];
    let head = 0;
    while (head < queue.length) {
      const i = queue[head++];
      for (let k = 0; k < 8; k++) {
        const nb = i + offsets[k];
        if (nb >= 0 && nb < size && !edge[nb] && nms[nb] >= low) {
          edge[nb] = 1;
          queue.push(nb);
        }
      }
    }

    // Trace 8-connected chains (endpoints first, then remaining loops)
    const visited = new Uint8Array(size);
    const neighborCount = (idx) => {
      let count = 0;
      for (let k = 0; k < 8; k++) {
        const nb = idx + offsets[k];
        if (nb >= 0 && nb < size && edge[nb] && !visited[nb]) count++;
      }
      return count;
    };

    const traceFrom = (startIdx) => {
      const chain = [];
      let cur = startIdx;
      let prevDx = 0;
      let prevDy = 0;
      let gradSum = 0;
      while (cur !== -1) {
        visited[cur] = 1;
        const y = Math.floor(cur / width);
        const x = cur - y * width;
        chain.push([x + 0.5, y + 0.5]);
        gradSum += nms[cur];
        let best = -1;
        let bestScore = -Infinity;
        for (let k = 0; k < 8; k++) {
          const nb = cur + offsets[k];
          if (nb < 0 || nb >= size || !edge[nb] || visited[nb]) continue;
          const ny = Math.floor(nb / width);
          const nx = nb - ny * width;
          const dx = nx - x;
          const dy = ny - y;
          const dist = (dx !== 0 && dy !== 0) ? 1.414 : 1;
          const dot = prevDx === 0 && prevDy === 0 ? 0 : (dx * prevDx + dy * prevDy) / dist;
          const score = dot * 3 - dist + nms[nb] * 0.002;
          if (score > bestScore) {
            bestScore = score;
            best = nb;
          }
        }
        if (best !== -1) {
          const ny = Math.floor(best / width);
          const nx = best - ny * width;
          prevDx = nx - x;
          prevDy = ny - y;
        }
        cur = best;
      }
      return { points: chain, meanGrad: chain.length ? gradSum / chain.length : 0 };
    };

    const rawChains = [];
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < size; i++) {
        if (!edge[i] || visited[i]) continue;
        if (pass === 0 && neighborCount(i) !== 1) continue;
        const traced = traceFrom(i);
        if (traced.points.length >= 8) rawChains.push(traced);
      }
    }

    // Simplify & rank chains by visual prominence (arc length * strength)
    const scored = [];
    for (const { points, meanGrad } of rawChains) {
      const len = polylineLength(points, false);
      if (len < 10) continue;
      const closed = Math.hypot(points[0][0] - points[points.length - 1][0], points[0][1] - points[points.length - 1][1]) <= 3.5;
      const smoothed = smoothPolyline(points, closed, 1);
      const simplified = rdpSimplify(smoothed, 0.95);
      if (simplified.length >= 2) {
        scored.push({
          points: simplified,
          closed,
          length: len,
          walkCost: closed ? len : len * 2,
          score: len * (0.4 + meanGrad / 255)
        });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const budget = outerPerimeter * 1.65;
    const kept = [];
    let used = 0;
    for (const item of scored) {
      if (kept.length >= 24 || (used + item.walkCost > budget && kept.length >= 4)) break;
      kept.push({ points: item.points, closed: item.closed, length: item.length, required: false });
      used += item.walkCost;
    }
    return kept;
  }

  // Build ONE continuous, unbroken closed single-line walk with ZERO pen-up gaps (matching Epicydle).
  // Uses Prim's minimum-bridge splicing: secondary loops and internal lines branch cleanly off the
  // closest point on the growing walk and retrace back out so every segment is consecutive and solid.
  function buildContinuousWalk(outerContours, internalChains) {
    if (!outerContours.length) return { samples: [], runs: { firstDown: true, edges: [] } };

    // Rotate primary outer silhouette so the walk begins cleanly at the topmost vertex.
    const primary = outerContours[0].points.slice();
    let topIdx = 0;
    for (let i = 1; i < primary.length; i++) {
      if (primary[i][1] < primary[topIdx][1] || (primary[i][1] === primary[topIdx][1] && primary[i][0] < primary[topIdx][0])) {
        topIdx = i;
      }
    }
    let walk = [...primary.slice(topIdx), ...primary.slice(0, topIdx)];

    const pool = [
      ...outerContours.slice(1).map(c => ({ points: c.points.slice(), closed: true, length: polylineLength(c.points, true), required: true })),
      ...internalChains.map(c => ({ points: c.points.slice(), closed: c.closed, length: c.length, required: false }))
    ];

    while (pool.length) {
      let bestPoolIdx = -1;
      let bestWalkIdx = 0;
      let bestDistSq = Infinity;
      let bestFlip = false;
      let bestRotate = 0;

      // Sample walk vertices slightly only if walk grows very large (keeps exact nearest search < 1ms)
      const walkStride = walk.length > 600 ? 2 : 1;

      for (let i = 0; i < pool.length; i++) {
        const cand = pool[i];
        const pts = cand.points;
        if (cand.closed) {
          const ptStride = Math.max(1, Math.floor(pts.length / 28));
          for (let j = 0; j < pts.length; j += ptStride) {
            const p = pts[j];
            for (let w = 0; w < walk.length; w += walkStride) {
              const d = (p[0] - walk[w][0]) ** 2 + (p[1] - walk[w][1]) ** 2;
              if (d < bestDistSq) {
                bestDistSq = d;
                bestPoolIdx = i;
                bestWalkIdx = w;
                bestRotate = j;
                bestFlip = false;
              }
            }
          }
        } else {
          const start = pts[0];
          const end = pts[pts.length - 1];
          for (let w = 0; w < walk.length; w += walkStride) {
            const wp = walk[w];
            const dStart = (start[0] - wp[0]) ** 2 + (start[1] - wp[1]) ** 2;
            if (dStart < bestDistSq) {
              bestDistSq = dStart;
              bestPoolIdx = i;
              bestWalkIdx = w;
              bestFlip = false;
              bestRotate = 0;
            }
            const dEnd = (end[0] - wp[0]) ** 2 + (end[1] - wp[1]) ** 2;
            if (dEnd < bestDistSq) {
              bestDistSq = dEnd;
              bestPoolIdx = i;
              bestWalkIdx = w;
              bestFlip = true;
              bestRotate = 0;
            }
          }
        }
      }

      if (bestPoolIdx === -1) break;
      const chosen = pool.splice(bestPoolIdx, 1)[0];
      const dist = Math.sqrt(bestDistSq);

      // Skip tiny isolated internal specks that would require a long bridge across blank interior
      if (!chosen.required && dist > (chosen.length >= 26 ? 26 : 15)) continue;

      const anchor = walk[bestWalkIdx];
      let detour;
      if (chosen.closed) {
        const rot = bestRotate > 0
          ? [...chosen.points.slice(bestRotate), ...chosen.points.slice(0, bestRotate)]
          : chosen.points;
        // Branch to loop start, trace full loop once, return to anchor
        detour = [...rot, rot[0], anchor];
      } else {
        const oriented = bestFlip ? chosen.points.slice().reverse() : chosen.points;
        // Branch along feature polyline and retrace cleanly back to anchor
        detour = [...oriented, ...oriented.slice(0, -1).reverse(), anchor];
      }
      walk.splice(bestWalkIdx + 1, 0, ...detour);
    }

    // Build closed continuous segments (every single segment is pen-down, zero gaps)
    const segments = [];
    let totalLen = 0;
    for (let i = 0; i < walk.length; i++) {
      const a = walk[i];
      const b = walk[(i + 1) % walk.length];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1e-4) continue;
      segments.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], start: totalLen, len });
      totalLen += len;
    }

    if (!segments.length || totalLen <= 0) return { samples: [], runs: { firstDown: true, edges: [] } };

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

    return { samples, runs: { firstDown: true, edges: [] } };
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
    const mask = new Uint8Array(S * S);
    for (let i = 0; i < S * S; i++) {
      if (imgData.data[i * 4 + 3] >= 120) mask[i] = 1;
    }

    const rawSilhouettes = extractSilhouetteContours(mask, S, S);
    if (!rawSilhouettes.length) return null;

    const primaryPerim = polylineLength(rawSilhouettes[0], true);
    const outerContours = [];
    for (let i = 0; i < rawSilhouettes.length; i++) {
      const perim = polylineLength(rawSilhouettes[i], true);
      if (i > 0 && perim < Math.max(18, primaryPerim * 0.06)) continue;
      const smoothed = smoothPolyline(rawSilhouettes[i], true, 2);
      const simplified = rdpSimplify(smoothed, 0.8);
      if (simplified.length >= 4) outerContours.push({ points: simplified, closed: true });
    }
    if (!outerContours.length) return null;

    const internalEdges = extractInternalEdges(imgData, mask, primaryPerim);
    const { samples, runs } = buildContinuousWalk(outerContours, internalEdges);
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
          if (attachTip && tip && r === runs.length - 1 && maxTau < 1) {
            ctx.lineTo(tip.x, tip.y);
          }
        }
      };

      ctx.lineCap = "round";
      ctx.lineJoin = "round";

      // Pen-up jump segments (only present if legacy clue data includes edges)
      if (upRuns.length) {
        traceRuns(upRuns, false);
        ctx.strokeStyle = palette.trail;
        ctx.lineWidth = Math.max(1, 1.5 * k);
        ctx.globalAlpha = 0.2 * alphaScale;
        ctx.stroke();
      }

      // Pen-down contours (glow + crisp core)
      if (downRuns.length) {
        traceRuns(downRuns, true);
        ctx.strokeStyle = palette.trail;
        ctx.lineWidth = Math.max(4, 10 * k);
        ctx.globalAlpha = (glowOverride ?? palette.glowAlpha) * alphaScale;
        ctx.stroke();

        ctx.lineWidth = Math.max(1.8, 2.8 * k);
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
