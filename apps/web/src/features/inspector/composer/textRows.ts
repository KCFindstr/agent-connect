/**
 * Which row of a text field a position is drawn on, soft wraps included. The browser does not tell, so a hidden
 * copy with the same type and width is measured.
 */

const COPIED_STYLES = ["font", "lineHeight", "padding", "letterSpacing", "wordSpacing", "tabSize"] as const;

/** Whether Up (`first`) or Down (`last`) has no row left to move to from `position`. */
export function isOnEdgeRow(field: HTMLTextAreaElement, position: number, edge: "first" | "last"): boolean {
  const { value } = field;
  const style = getComputedStyle(field);
  const copy = document.createElement("div");
  for (const name of COPIED_STYLES) copy.style[name] = style[name];
  Object.assign(copy.style, {
    position: "fixed", left: "0", top: "0", visibility: "hidden", boxSizing: "border-box",
    width: `${field.clientWidth}px`, whiteSpace: "pre-wrap", overflowWrap: "break-word",
  });
  // The end of the text needs something without width to measure.
  const text = document.createTextNode(`${value}\u200b`);
  copy.append(text);
  document.body.append(copy);
  /** Middle of the row that the character after `offset` is on. */
  const rowOf = (offset: number): number => {
    const range = document.createRange();
    range.setStart(text, offset);
    range.setEnd(text, offset + 1);
    const box = range.getClientRects()[0] ?? range.getBoundingClientRect();
    return (box.top + box.bottom) / 2;
  };
  // Characters from different fonts on one row differ a little in height.
  const same = Math.abs(rowOf(position) - rowOf(edge === "first" ? 0 : value.length)) < parseFloat(style.fontSize) / 2;
  copy.remove();
  return same;
}
