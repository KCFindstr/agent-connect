// The film layer: titles, captions, cut-ins, wipes and the pointer, drawn above the app (outside
// <body>, so the film camera never moves them).

let root: HTMLDivElement | null = null;

export function layer(): HTMLDivElement {
  if (root) return root;
  root = document.createElement("div");
  root.id = "film-layer";
  document.documentElement.appendChild(root);
  return root;
}
