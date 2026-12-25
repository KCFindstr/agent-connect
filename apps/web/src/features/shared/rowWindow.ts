/**
 * Which rows of a long list to draw, the way code editors do it: only the ones near the viewport, with
 * empty space standing in for the rest. Rows are handled in blocks so scrolling a few lines changes
 * nothing. A block's height is estimated until it has been drawn once, then measured, so wrapped lines
 * and taller rows work too.
 */

export const ROW_BLOCK = 32;

/** Shorter lists are drawn whole: they are fast anyway, and the browser's own tools see every row. */
export const ROW_WINDOW_MIN = 400;

export class RowHeights {
  readonly blocks: number;
  private rowHeight: number;
  private readonly measured: Float64Array;
  private calibrated = false;

  constructor(
    readonly count: number,
    rowHeight: number,
    /** Rows known to be taller, by how much: keeps the estimate close before they are drawn. */
    private readonly extra: ReadonlyMap<number, number> = new Map(),
  ) {
    this.blocks = Math.ceil(count / ROW_BLOCK);
    this.rowHeight = rowHeight;
    this.measured = new Float64Array(this.blocks).fill(Number.NaN);
  }

  rowsIn(block: number): number {
    return Math.min(ROW_BLOCK, this.count - block * ROW_BLOCK);
  }

  private extraIn(block: number): number {
    if (this.extra.size === 0) return 0;
    let sum = 0;
    const start = block * ROW_BLOCK;
    for (let row = start; row < start + this.rowsIn(block); row += 1) sum += this.extra.get(row) ?? 0;
    return sum;
  }

  height(block: number): number {
    const known = this.measured[block]!;
    return Number.isNaN(known) ? this.rowsIn(block) * this.rowHeight + this.extraIn(block) : known;
  }

  /** Records a drawn block. The first one also corrects the estimate for every block not drawn yet. */
  measure(block: number, height: number): boolean {
    if (!(height > 0) || Math.abs(this.height(block) - height) < 0.01) return false;
    this.measured[block] = height;
    if (!this.calibrated) this.rowHeight = Math.max(1, (height - this.extraIn(block)) / this.rowsIn(block));
    return true;
  }

  /** The estimate stays as it is from here on. */
  settle(): void {
    this.calibrated = true;
  }

  top(block: number): number {
    let sum = 0;
    for (let i = 0; i < block; i += 1) sum += this.height(i);
    return sum;
  }

  total(): number {
    return this.top(this.blocks);
  }

  rowTop(row: number): number {
    const block = Math.min(Math.max(0, this.blocks - 1), Math.floor(row / ROW_BLOCK));
    if (this.blocks === 0) return 0;
    return this.top(block) + ((row - block * ROW_BLOCK) * this.height(block)) / this.rowsIn(block);
  }

  /** The block at `y`, and where that block starts. */
  blockAt(y: number): { block: number; top: number } {
    let top = 0;
    for (let block = 0; block < this.blocks - 1; block += 1) {
      const next = top + this.height(block);
      if (y < next) return { block, top };
      top = next;
    }
    return { block: Math.max(0, this.blocks - 1), top };
  }
}

export interface BlockRange {
  first: number;
  last: number;
}

/** Blocks covering `top..bottom` plus `margin` on both sides. */
export function blocksInView(heights: RowHeights, top: number, bottom: number, margin: number): BlockRange {
  return { first: heights.blockAt(top - margin).block, last: heights.blockAt(bottom + margin).block };
}

export type RowPart = { kind: "rows"; from: number; to: number } | { kind: "space"; height: number };

/**
 * The drawn blocks (`range` plus `pinned` ones elsewhere) as row runs, each followed by the empty space
 * up to the next run. The list always ends with a space, so every run has an element after it.
 */
export function rowParts(heights: RowHeights, range: BlockRange, pinned: readonly number[]): RowPart[] {
  const drawn = new Set<number>();
  for (let block = range.first; block <= range.last; block += 1) drawn.add(block);
  for (const block of pinned) drawn.add(block);
  const parts: RowPart[] = [];
  let space = 0;
  const close = (): void => {
    parts.push({ kind: "space", height: space });
    space = 0;
  };
  for (let block = 0; block < heights.blocks; block += 1) {
    if (!drawn.has(block)) {
      space += heights.height(block);
      continue;
    }
    const from = block * ROW_BLOCK;
    const to = from + heights.rowsIn(block);
    const last = parts.at(-1);
    if (last?.kind === "rows" && space === 0) {
      last.to = to;
    } else {
      close();
      parts.push({ kind: "rows", from, to });
    }
  }
  close();
  return parts;
}
