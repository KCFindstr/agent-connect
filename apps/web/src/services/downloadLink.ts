/** Lets the browser save what `href` points at. `name` counts only where the answer does not name the file. */
export function clickDownloadLink(href: string, name: string): void {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = name;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

/** Offers content held by the page as a file to save. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  clickDownloadLink(url, name);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
