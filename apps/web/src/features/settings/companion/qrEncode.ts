/**
 * Minimal, dependency-free QR Code encoder (ISO/IEC 18004): byte mode, error-correction level M,
 * versions 1–40 (≤ 2331 UTF-8 bytes; long HTTPS pairing URLs of 200+ bytes land around version 10).
 * Follows the public-domain reference algorithm by Project Nayuki: Reed–Solomon over GF(2⁸)/0x11D,
 * block interleaving, every alignment pattern, version-information blocks (v ≥ 7), the 16-bit
 * byte-mode count field (v ≥ 10), and all eight masks scored with the standard penalty rules.
 * Deterministic: same text → same matrix.
 */

/** `[version]` → EC codewords per block at level M (index 0 unused). */
const ECC_PER_BLOCK_M = [
  0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28,
  28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
] as const;
/** `[version]` → number of error-correction blocks at level M (index 0 unused). */
const BLOCKS_M = [
  0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37,
  38, 40, 43, 45, 47, 49,
] as const;
export const MAX_QR_VERSION = 40;
/** Format-info bits for level M are `00`. */
const ECL_M_FORMAT_BITS = 0;

export interface QrMatrix {
  version: number;
  size: number;
  /** `modules[y][x]` — true = dark. */
  modules: boolean[][];
}

function rawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignCount = Math.floor(version / 7) + 2;
    result -= (25 * alignCount - 10) * alignCount - 55;
    // Two 6×3 version-information blocks occupy 36 modules from version 7 on.
    if (version >= 7) result -= 36;
  }
  return result;
}

function dataCodewordCount(version: number): number {
  return Math.floor(rawDataModules(version) / 8) - (ECC_PER_BLOCK_M[version] ?? 0) * (BLOCKS_M[version] ?? 1);
}

function gfMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j] ?? 0, root) ^ (j + 1 < degree ? (result[j + 1] ?? 0) : 0);
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() ?? 0);
    result.push(0);
    divisor.forEach((coefficient, index) => {
      result[index] = (result[index] ?? 0) ^ gfMultiply(coefficient, factor);
    });
  }
  return result;
}

/** Byte-mode character-count field width: 8 bits for versions 1–9, 16 bits from version 10. */
function countBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function encodeSegment(bytes: Uint8Array): { version: number; codewords: number[] } | null {
  for (let version = 1; version <= MAX_QR_VERSION; version += 1) {
    const capacity = dataCodewordCount(version) * 8;
    const lengthBits = countBits(version);
    if (bytes.length >= 2 ** lengthBits || 4 + lengthBits + bytes.length * 8 > capacity) continue;
    const bits: number[] = [];
    const push = (value: number, length: number): void => {
      for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
    };
    push(0b0100, 4);
    push(bytes.length, lengthBits);
    bytes.forEach((byte) => push(byte, 8));
    push(0, Math.min(4, capacity - bits.length));
    push(0, (8 - (bits.length % 8)) % 8);
    for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
    const codewords: number[] = [];
    for (let i = 0; i < bits.length; i += 8) codewords.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
    return { version, codewords };
  }
  return null;
}

function interleaveWithEcc(data: readonly number[], version: number): number[] {
  const blockCount = BLOCKS_M[version] ?? 1;
  const eccLength = ECC_PER_BLOCK_M[version] ?? 0;
  const rawCodewords = Math.floor(rawDataModules(version) / 8);
  const shortBlocks = blockCount - (rawCodewords % blockCount);
  const shortBlockLength = Math.floor(rawCodewords / blockCount);
  const divisor = rsDivisor(eccLength);
  const blocks: number[][] = [];
  for (let i = 0, offset = 0; i < blockCount; i += 1) {
    const chunk = data.slice(offset, offset + shortBlockLength - eccLength + (i < shortBlocks ? 0 : 1));
    offset += chunk.length;
    const ecc = rsRemainder(chunk, divisor);
    if (i < shortBlocks) chunk.push(0);
    blocks.push([...chunk, ...ecc]);
  }
  const result: number[] = [];
  const blockLength = blocks[0]?.length ?? 0;
  for (let i = 0; i < blockLength; i += 1) {
    blocks.forEach((block, j) => {
      if (i !== shortBlockLength - eccLength || j >= shortBlocks) result.push(block[i] ?? 0);
    });
  }
  return result;
}

/** Centre coordinates of alignment patterns along each axis (empty for version 1). */
export function alignmentPatternPositions(version: number, size: number = version * 4 + 17): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = version === 32 ? 26 : Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const result = [6];
  for (let position = size - 7; result.length < count; position -= step) result.splice(1, 0, position);
  return result;
}

class MatrixBuilder {
  readonly size: number;
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];

  constructor(size: number) {
    this.size = size;
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
    this.isFunction = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  }

  setFunction(x: number, y: number, dark: boolean): void {
    const row = this.modules[y];
    const fnRow = this.isFunction[y];
    if (!row || !fnRow || x < 0 || x >= this.size) return;
    row[x] = dark;
    fnRow[x] = true;
  }

  drawFunctionPatterns(version: number): void {
    const { size } = this;
    for (let i = 0; i < size; i += 1) {
      this.setFunction(6, i, i % 2 === 0);
      this.setFunction(i, 6, i % 2 === 0);
    }
    for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -4; dx <= 4; dx += 1) {
          const distance = Math.max(Math.abs(dx), Math.abs(dy));
          const x = cx + dx;
          const y = cy + dy;
          if (x >= 0 && x < size && y >= 0 && y < size) this.setFunction(x, y, distance !== 2 && distance !== 4);
        }
      }
    }
    const positions = alignmentPatternPositions(version, size);
    const last = positions.length - 1;
    positions.forEach((cy, i) =>
      positions.forEach((cx, j) => {
        // Skip the three corners occupied by finder patterns.
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
        for (let dy = -2; dy <= 2; dy += 1) {
          for (let dx = -2; dx <= 2; dx += 1) this.setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }),
    );
    this.drawFormatBits(0);
    this.drawVersionBits(version);
  }

  /** 18-bit BCH(18,6) version information, mirrored bottom-left and top-right (versions ≥ 7). */
  drawVersionBits(version: number): void {
    if (version < 7) return;
    let remainder = version;
    for (let i = 0; i < 12; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 11) * 0x1f25);
    const bits = (version << 12) | remainder;
    for (let i = 0; i < 18; i += 1) {
      const dark = ((bits >>> i) & 1) !== 0;
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.setFunction(a, b, dark);
      this.setFunction(b, a, dark);
    }
  }

  drawFormatBits(mask: number): void {
    const { size } = this;
    const data = (ECL_M_FORMAT_BITS << 3) | mask;
    let remainder = data;
    for (let i = 0; i < 10; i += 1) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
    const bits = ((data << 10) | remainder) ^ 0x5412;
    const bit = (index: number): boolean => ((bits >>> index) & 1) !== 0;
    for (let i = 0; i <= 5; i += 1) this.setFunction(8, i, bit(i));
    this.setFunction(8, 7, bit(6));
    this.setFunction(8, 8, bit(7));
    this.setFunction(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) this.setFunction(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) this.setFunction(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) this.setFunction(8, size - 15 + i, bit(i));
    this.setFunction(8, size - 8, true);
  }

  drawCodewords(codewords: readonly number[]): void {
    const { size } = this;
    let index = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vertical = 0; vertical < size; vertical += 1) {
        for (let j = 0; j < 2; j += 1) {
          const x = right - j;
          const upward = ((right + 1) & 2) === 0;
          const y = upward ? size - 1 - vertical : vertical;
          const row = this.modules[y];
          if (!row || this.isFunction[y]?.[x] || index >= codewords.length * 8) continue;
          row[x] = (((codewords[index >>> 3] ?? 0) >>> (7 - (index & 7))) & 1) !== 0;
          index += 1;
        }
      }
    }
  }

  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y += 1) {
      const row = this.modules[y];
      if (!row) continue;
      for (let x = 0; x < this.size; x += 1) {
        if (this.isFunction[y]?.[x]) continue;
        const invert = [
          (x + y) % 2 === 0,
          y % 2 === 0,
          x % 3 === 0,
          (x + y) % 3 === 0,
          (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
          ((x * y) % 2) + ((x * y) % 3) === 0,
          (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
          (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
        ][mask];
        if (invert) row[x] = !row[x];
      }
    }
  }

  penalty(): number {
    const { size, modules } = this;
    const at = (x: number, y: number): boolean => modules[y]?.[x] ?? false;
    let score = 0;
    const finderLike = [true, false, true, true, true, false, true];
    for (let pass = 0; pass < 2; pass += 1) {
      for (let a = 0; a < size; a += 1) {
        const line = Array.from({ length: size }, (_, b) => (pass === 0 ? at(b, a) : at(a, b)));
        let run = 1;
        for (let b = 1; b <= size; b += 1) {
          if (b < size && line[b] === line[b - 1]) run += 1;
          else {
            if (run >= 5) score += 3 + (run - 5);
            run = 1;
          }
        }
        for (let b = 0; b + 7 <= size; b += 1) {
          if (!finderLike.every((dark, k) => line[b + k] === dark)) continue;
          const lightBefore = b >= 4 && [1, 2, 3, 4].every((k) => line[b - k] === false);
          const lightAfter = b + 11 <= size && [7, 8, 9, 10].every((k) => line[b + k] === false);
          if (lightBefore || lightAfter) score += 40;
        }
      }
    }
    let dark = 0;
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        if (at(x, y)) dark += 1;
        if (x + 1 < size && y + 1 < size && at(x, y) === at(x + 1, y) && at(x, y) === at(x, y + 1) && at(x, y) === at(x + 1, y + 1)) score += 3;
      }
    }
    const total = size * size;
    score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
    return score;
  }
}

/** Encode UTF-8 `text` as a QR matrix, or `null` when it exceeds version 40-M (2331 bytes). */
export function encodeQr(text: string): QrMatrix | null {
  const segment = encodeSegment(new TextEncoder().encode(text));
  if (!segment) return null;
  const { version } = segment;
  const builder = new MatrixBuilder(version * 4 + 17);
  builder.drawFunctionPatterns(version);
  builder.drawCodewords(interleaveWithEcc(segment.codewords, version));
  let bestMask = 0;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    builder.applyMask(mask);
    builder.drawFormatBits(mask);
    const score = builder.penalty();
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
    }
    builder.applyMask(mask);
  }
  builder.applyMask(bestMask);
  builder.drawFormatBits(bestMask);
  return { version, size: builder.size, modules: builder.modules };
}
