import type { AttachmentSupport, HarnessKind, PromptAttachment } from "@acr/shared-types";
import { DaemonClientError } from "../errors";
import type { AttachmentLimits } from "../fileLimits";
import { randomId } from "../requestId";
import { nowIso } from "./constants";

export function demoAttachmentSupport(harness: HarnessKind): AttachmentSupport {
  return {
    image: harness === "byok" ? "path" : "native",
    audio: harness === "acp" ? "native" : "path",
    video: harness === "acp" ? "native" : "path",
    pdf: harness === "claude_code" || harness === "acp" ? "native" : "path",
    text: "path", other: "path",
  };
}

export function createDemoAttachments(inUse: (id: string) => boolean, limits: () => AttachmentLimits) {
  const files = new Map<string, { attachment: PromptAttachment; bytes: Uint8Array }>();
  const unreadable = () => new DaemonClientError("ATTACHMENT_UNREADABLE", "Attachment could not be read");
  const large = () => new DaemonClientError("ATTACHMENT_TOO_LARGE", "Attachment exceeds the byte limit");
  const get = (id: string) => {
    const file = files.get(id);
    if (!file) throw unreadable();
    return file;
  };
  return {
    add({ name, bytes }: { name: string; bytes: Uint8Array }): PromptAttachment {
      if (bytes.length > limits().fileBytes) throw large();
      const safe = [...(name.split(/[\/\\:]/).at(-1) ?? "").replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u206f]/gu, "")
        .replace(/[<>"|?*]/g, "_")].slice(0, 160).join("").replace(/^[.\s]+|[.\s]+$/g, "");
      const prefix = String.fromCharCode(...bytes.subarray(0, 24));
      const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      let mime = "application/octet-stream";
      let kind: PromptAttachment["kind"] = "other";
      let width: number | null = null;
      let height: number | null = null;
      if (prefix.startsWith("\x89PNG\r\n\x1a\n")) {
        mime = "image/png"; kind = "image";
        if (bytes.length >= 24 && prefix.slice(12, 16) === "IHDR") {
          width = data.getUint32(16);
          height = data.getUint32(20);
        }
      } else if (prefix.startsWith("GIF87a") || prefix.startsWith("GIF89a")) {
        mime = "image/gif"; kind = "image";
        if (bytes.length >= 10) {
          width = data.getUint16(6, true);
          height = data.getUint16(8, true);
        }
      } else if (prefix.startsWith("\xff\xd8\xff")) {
        mime = "image/jpeg"; kind = "image";
      } else if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WEBP") {
        mime = "image/webp"; kind = "image";
      } else if (prefix.startsWith("%PDF-")) {
        mime = "application/pdf"; kind = "pdf";
      } else if (prefix.startsWith("RIFF") && prefix.slice(8, 12) === "WAVE") {
        mime = "audio/wav"; kind = "audio";
      } else if (prefix.slice(4, 8) === "ftyp") {
        mime = "video/mp4"; kind = "video";
      } else {
        try {
          const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trimStart();
          if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) {
            kind = "text";
            mime = /^<svg\b/.test(text) || (text.startsWith("<?xml") && text.includes("<svg")) ? "image/svg+xml" : "text/plain";
          }
        } catch {
          // Unknown binary data keeps its generic MIME.
        }
      }
      if (!width || !height) width = height = null;
      const attachment: PromptAttachment = { attachmentId: randomId("attachment"), name: safe || "attachment",
        mime, kind, sizeBytes: bytes.length, width, height, available: true, createdAt: nowIso() };
      files.set(attachment.attachmentId, { attachment, bytes: Uint8Array.from(bytes) });
      return attachment;
    },
    resolve(ids: readonly string[]): PromptAttachment[] {
      const { count, totalBytes } = limits();
      if (ids.length > count) throw new DaemonClientError("TOO_MANY_ATTACHMENTS", `A prompt may include at most ${count} files`);
      if (new Set(ids).size !== ids.length) throw new DaemonClientError("INVALID_INPUT", "Duplicate attachment ID");
      const attachments = ids.map((id) => get(id).attachment);
      if (attachments.reduce((size, file) => size + file.sizeBytes, 0) > totalBytes) throw large();
      return attachments;
    },
    read(id: string) {
      const file = get(id);
      return { mime: file.attachment.mime, bytes: Uint8Array.from(file.bytes) };
    },
    nameOf: (id: string): string => get(id).attachment.name,
    remove(id: string): void {
      if (inUse(id) || !files.delete(id)) throw unreadable();
    },
  };
}
