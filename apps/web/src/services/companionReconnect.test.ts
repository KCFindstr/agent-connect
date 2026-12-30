import type { CompanionCampusSnapshot } from "@acr/shared-types";

import { clearCompanionSession, verifyCompanionSession } from "./companionBridge";
import { createCompanionClient } from "./companionClient";
import type { DaemonClientEvent } from "./types";

function assert(condition: unknown, label: string): asserts condition {
  if (!condition) throw new Error(label);
}

const EPOCH = 5;
const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const SNAPSHOT: CompanionCampusSnapshot = {
  daemonEpoch: EPOCH,
  projects: [],
  seats: [],
  pendingApprovals: [],
  desktopAccess: true,
  fullSnapshot: {
    daemonEpoch: EPOCH,
    schemaVersion: 1,
    projects: [],
    seats: [],
    objects: [],
    tiles: [],
    runtimes: [],
    healthProblems: [],
    generatedAt: "2026-12-10T00:00:00Z",
  },
  generatedAt: "2026-12-10T00:00:00Z",
};

class FakeSocket {
  static opened: FakeSocket[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.opened.push(this);
  }
  close(): void {}
  greet(): void {
    this.onmessage?.({ data: JSON.stringify({ kind: "hello", daemonEpoch: EPOCH }) });
  }
}

export async function runCompanionReconnectTests(): Promise<{ passed: number }> {
  let passed = 0;
  const names = ["window", "WebSocket", "fetch", "document"] as const;
  const before = names.map((name) => Object.getOwnPropertyDescriptor(globalThis, name));
  let releaseArtifact = (): void => undefined;
  let releaseUpload = (): void => undefined;
  let downloadSize = 0;
  const saved: string[] = [];
  const link = { href: "", download: "", rel: "", remove: () => undefined, click: () => saved.push(`${link.download} ${link.href}`) };
  const reply = (body: BodyInit, headers: Record<string, string>): Response =>
    new Response(body, { status: 200, headers: { "x-acr-daemon-epoch": String(EPOCH), ...headers } });
  const values: Record<(typeof names)[number], unknown> = {
    window: { location: { protocol: "https:", hostname: "guild.example", origin: "https://guild.example" }, addEventListener: () => undefined, removeEventListener: () => undefined },
    WebSocket: FakeSocket,
    document: { createElement: () => link, body: { appendChild: () => undefined }, addEventListener: () => undefined, removeEventListener: () => undefined },
    fetch: async (url: string) => {
      if (url.includes("/downloads?")) {
        return url.includes("check=true")
          ? reply(JSON.stringify({ name: "clip.mp4", byteSize: downloadSize, limitBytes: 100 }), { "content-type": "application/json" })
          : reply(new Uint8Array(3), { "x-acr-attachment-mime": "video/mp4" });
      }
      if (url.endsWith("/auth/session")) return reply(JSON.stringify({ deviceId: "ipad", csrfToken: "key", expiresAt: "2026-12-11T00:00:00Z" }), {});
      if (url.endsWith("/attachments")) {
        await new Promise<void>((resolve) => {
          releaseUpload = resolve;
        });
        return reply(JSON.stringify({ attachmentId: "file-1", name: "big.png", mime: "image/png", kind: "image", sizeBytes: 2, available: true, createdAt: "2026-12-10T00:00:00Z" }), {});
      }
      if (!url.includes("/artifacts/")) return reply(JSON.stringify(SNAPSHOT), { "content-type": "application/json" });
      await new Promise<void>((resolve) => {
        releaseArtifact = resolve;
      });
      return reply(new Uint8Array([104, 105]), { "x-acr-attachment-mime": "text/html" });
    },
  };
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: values[name] });
  try {
    // 1. Views that subscribe again on every session change must not skip the wait between refused sockets.
    {
      const client = createCompanionClient();
      const resubscribe = (event: DaemonClientEvent): void => {
        if (event.kind === "scope_reset") setTimeout(() => client.subscribe(() => undefined), 0);
      };
      client.subscribe(resubscribe);
      const refuse = async (): Promise<void> => {
        FakeSocket.opened.at(-1)?.onclose?.();
        await tick(60);
      };
      await refuse();
      const early = FakeSocket.opened.length;
      await refuse();
      assert(early === 1 && FakeSocket.opened.length === 1, `one socket until the first wait is over (${FakeSocket.opened.length})`);
      await tick(1050);
      assert(Number(FakeSocket.opened.length) === 2, "then exactly one more");
      client.dispose();
      passed += 1;
    }

    // 2. A stored file already on its way survives a dropped socket.
    {
      FakeSocket.opened = [];
      const client = createCompanionClient();
      client.subscribe(() => undefined);
      FakeSocket.opened[0]?.greet();
      await client.getCampusSnapshot();
      await tick();
      const read = client.readWhiteboardArtifact("pod-1", "art-1").then((value) => value.bytes.length, (error: unknown) => String(error));
      await tick();
      FakeSocket.opened[0]?.onclose?.();
      await tick();
      releaseArtifact();
      const outcome = await read;
      assert(outcome === 2, `the bytes arrive although the socket dropped (${outcome})`);
      client.dispose();
      passed += 1;
    }

    // 3. So does a file being uploaded.
    {
      FakeSocket.opened = [];
      await verifyCompanionSession();
      const client = createCompanionClient();
      client.subscribe(() => undefined);
      FakeSocket.opened[0]?.greet();
      await client.getCampusSnapshot();
      await tick();
      const upload = client.addPromptAttachment({ name: "big.png", bytes: new Uint8Array([1, 2]) }).then((file) => file.attachmentId, (error: unknown) => String(error));
      await tick();
      FakeSocket.opened[0]?.onclose?.();
      await tick();
      releaseUpload();
      const outcome = await upload;
      assert(outcome === "file-1", `the file is added although the socket dropped (${outcome})`);
      client.dispose();
      clearCompanionSession();
      passed += 1;
    }

    // 4. A download is asked about first, then left to the browser; one over the limit is not started.
    {
      const client = createCompanionClient();
      await client.getCampusSnapshot();
      const file = { kind: "file", projectId: "pod-1", path: "out/片头 clip.mp4" } as const;
      downloadSize = 101;
      const refused = await client.downloadFile(file);
      assert(refused.state === "too_large" && refused.limitBytes === 100 && saved.join() === "", "a file over the limit is not downloaded");
      downloadSize = 100;
      const started = await client.downloadFile(file);
      const [name, href] = saved[0]?.split(" ") ?? [];
      const asked = new URL(href ?? "", "https://guild.example");
      assert(started.state === "started" && saved.length === 1 && name === "clip.mp4", "the browser downloads it");
      assert(asked.pathname === "/api/v1/downloads" && asked.searchParams.get("source") === JSON.stringify(file) && !asked.searchParams.has("check"), "the link names the file");
      const read = await client.readFileContent(file);
      assert(read.mime === "video/mp4" && read.bytes.length === 3, "a preview reads the same file");
      client.dispose();
      passed += 1;
    }
  } finally {
    names.forEach((name, index) => {
      const descriptor = before[index];
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  return { passed };
}
