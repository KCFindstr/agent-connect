/** Turning placed furniture keeps its footprint's top corner: a flip covers the same tiles. */
import { anchorTurnedInPlace, cellKey, footprintCells } from "./IsoMath";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(`turnInPlace test failed: ${message}`);
}

const tiles = (anchor: { gx: number; gz: number }, w: number, h: number, rot: number): string =>
  footprintCells(anchor, w, h, rot).map((cell) => cellKey(cell.gx, cell.gz)).sort().join(" ");

export function runTurnInPlaceTests(): { passed: number } {
  let passed = 0;
  const anchor = { gx: 5, gz: 3 };

  // 1. A flip covers exactly the tiles the piece had, from every starting rotation.
  for (const [w, h] of [[2, 1], [1, 2], [3, 2], [1, 1]] as const) {
    for (const from of [0, 1, 2, 3]) {
      const start = anchorTurnedInPlace(anchor, w, h, 0, from);
      const flipped = anchorTurnedInPlace(start, w, h, from, from + 2);
      assert(tiles(flipped, w, h, from + 2) === tiles(start, w, h, from), `${w}x${h} flip from ${from} keeps its tiles`);
    }
  }
  passed += 1;

  // 2. Two quarter turns land where one flip does, and four bring the piece home.
  let quarter = anchor;
  for (let step = 1; step <= 4; step += 1) {
    quarter = anchorTurnedInPlace(quarter, 2, 1, step - 1, step);
    if (step === 2) assert(tiles(quarter, 2, 1, 2) === tiles(anchorTurnedInPlace(anchor, 2, 1, 0, 2), 2, 1, 2), "two quarter turns equal a flip");
  }
  assert(quarter.gx === anchor.gx && quarter.gz === anchor.gz, "four quarter turns come back to the start");
  passed += 1;

  // 3. A quarter turn keeps the top corner where it was.
  const turned = footprintCells(anchorTurnedInPlace(anchor, 2, 1, 0, 1), 2, 1, 1);
  assert(Math.min(...turned.map((cell) => cell.gx)) === 5 && Math.min(...turned.map((cell) => cell.gz)) === 3, "quarter turn keeps the top corner");
  passed += 1;

  return { passed };
}
