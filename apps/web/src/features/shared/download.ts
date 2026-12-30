import { saveBlob } from "../../services/downloadLink";

/** Offers text as a file to save. */
export function downloadText(text: string, filename: string, type: string): void {
  saveBlob(new Blob([text], { type: `${type};charset=utf-8` }), filename);
}
