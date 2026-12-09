(() => {
  "use strict";

  // QR Code Model 2, byte mode, error correction L.
  const configurations = [
    { version: 5, capacity: 106, blocks: [108], eccBytes: 26, alignment: [6, 30] },
    { version: 40, capacity: 2953, blocks: [...Array(19).fill(118), ...Array(6).fill(119)],
      eccBytes: 30, alignment: [6, 30, 58, 86, 114, 142, 170] }
  ];

  function multiply(a, b) {
    let product = 0;
    while (b) {
      if (b & 1) product ^= a;
      a <<= 1;
      if (a & 256) a ^= 0x11d;
      b >>>= 1;
    }
    return product;
  }

  function codewords(bytes, { version, blocks, eccBytes }) {
    const dataBytes = blocks.reduce((total, length) => total + length, 0);
    const bits = [];
    const append = (number, width) => {
      for (let bit = width - 1; bit >= 0; bit--) bits.push((number >>> bit) & 1);
    };
    append(4, 4);
    append(bytes.length, version < 10 ? 8 : 16);
    for (const byte of bytes) append(byte, 8);
    append(0, 4);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((word, bit) => (word << 1) | bit, 0));
    for (let pad = 0; data.length < dataBytes; pad++) data.push(pad % 2 ? 0x11 : 0xec);

    let generator = [1];
    for (let i = 0, root = 1; i < eccBytes; i++, root = multiply(root, 2)) {
      const next = Array(generator.length + 1).fill(0);
      generator.forEach((coefficient, j) => {
        next[j] ^= coefficient;
        next[j + 1] ^= multiply(coefficient, root);
      });
      generator = next;
    }
    let offset = 0;
    const chunks = blocks.map(length => {
      const part = data.slice(offset, offset + length);
      offset += length;
      const remainder = [...part, ...Array(eccBytes).fill(0)];
      for (let i = 0; i < length; i++) {
        const factor = remainder[i];
        generator.forEach((coefficient, j) => { remainder[i + j] ^= multiply(coefficient, factor); });
      }
      return { part, ecc: remainder.slice(length) };
    });
    const interleaved = [];
    for (let i = 0; i < Math.max(...blocks); i++) {
      for (const { part } of chunks) if (i < part.length) interleaved.push(part[i]);
    }
    for (let i = 0; i < eccBytes; i++) {
      for (const { ecc } of chunks) interleaved.push(ecc[i]);
    }
    return interleaved;
  }

  function matrix(value) {
    const bytes = new TextEncoder().encode(value);
    const config = configurations.find(item => bytes.length <= item.capacity);
    if (!config) return null;
    const { version, alignment } = config;
    const size = version * 4 + 17;
    const words = codewords(bytes, config);
    const cells = Array.from({ length: size }, () => Array(size).fill(null));
    const put = (x, y, dark) => {
      if (x >= 0 && x < size && y >= 0 && y < size) cells[y][x] = dark;
    };
    for (let i = 0; i < size; i++) {
      put(6, i, i % 2 === 0);
      put(i, 6, i % 2 === 0);
    }
    const patterns = [[3, 3, 4], [size - 4, 3, 4], [3, size - 4, 4]];
    const last = alignment.at(-1);
    for (const x of alignment) {
      for (const y of alignment) {
        if (x === 6 && (y === 6 || y === last) || x === last && y === 6) continue;
        patterns.push([x, y, 2]);
      }
    }
    for (const [cx, cy, radius] of patterns) {
      for (let y = -radius; y <= radius; y++) {
        for (let x = -radius; x <= radius; x++) {
          const distance = Math.max(Math.abs(x), Math.abs(y));
          put(cx + x, cy + y, radius === 4 ? distance !== 2 && distance !== 4 : distance !== 1);
        }
      }
    }
    // Precomputed format bits for error correction L and mask 0.
    const format = index => ((0x77c4 >> index) & 1) === 1;
    for (let i = 0; i <= 5; i++) put(8, i, format(i));
    put(8, 7, format(6)); put(8, 8, format(7)); put(7, 8, format(8));
    for (let i = 9; i < 15; i++) put(14 - i, 8, format(i));
    for (let i = 0; i < 8; i++) put(size - 1 - i, 8, format(i));
    for (let i = 8; i < 15; i++) put(8, size - 15 + i, format(i));
    put(8, size - 8, true);
    if (version >= 7) {
      let remainder = version;
      for (let i = 0; i < 12; i++) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
      const bits = (version << 12) | remainder;
      for (let i = 0; i < 18; i++) {
        const x = size - 11 + i % 3, y = Math.floor(i / 3);
        const dark = Boolean((bits >>> i) & 1);
        put(x, y, dark);
        put(y, x, dark);
      }
    }

    let bit = 0;
    let up = true;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right--;
      for (let row = 0; row < size; row++) {
        const y = up ? size - 1 - row : row;
        for (let x = right; x >= right - 1; x--) {
          if (cells[y][x] !== null) continue;
          const on = ((words[bit >>> 3] ?? 0) >>> (7 - (bit & 7))) & 1;
          cells[y][x] = Boolean(on ^ ((x + y) % 2 === 0));
          bit++;
        }
      }
      up = !up;
    }
    return cells;
  }

  function draw(canvas, value) {
    const cells = matrix(value);
    if (!cells) return false;
    const size = cells.length;
    const scale = 4;
    canvas.width = canvas.height = (size + 8) * scale;
    const context = canvas.getContext("2d");
    context.fillStyle = "white";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "black";
    cells.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) context.fillRect((x + 4) * scale, (y + 4) * scale, scale, scale);
    }));
    return true;
  }

  window.PokedexInviteQR = { draw };
})();
