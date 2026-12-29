import { pinnedCompanionOrigin, probeCompanion } from "./companionBridge";
import { dropClientLog, pendingClientLog } from "./clientLog";

export async function runCompanionOriginTests(): Promise<{ passed: number }> {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const previousFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return Response.json({ status: "ok", daemonEpoch: 1 });
  };

  let passed = 0;
  try {
    for (const [origin, allowed] of [
      ["http://10.0.0.2:41732", true],
      ["http://172.31.2.3:41732", true],
      ["http://192.168.1.20:41732", true],
      ["https://companion.example.test", true],
      ["http://127.0.0.1:41731", false],
      ["http://172.32.0.1:41732", false],
      ["http://companion.example.test", false],
    ] as const) {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: { location: new URL(origin + "/pair?challenge=fixture") },
      });
      calls.length = 0;
      const expected = allowed ? origin : null;
      if (pinnedCompanionOrigin() !== expected || await probeCompanion() !== allowed) {
        throw new Error(`Unexpected Companion origin or health probe result for ${origin}`);
      }
      if (allowed ? calls.length !== 1 || calls[0] !== origin + "/api/v1/health" : calls.length !== 0) {
        throw new Error(`Unexpected Companion HTTP request for ${origin}`);
      }
      passed += 1;
    }

    // An answer that arrives whole but is no reply of the daemon reaches the log, with its status and without ids.
    Object.defineProperty(globalThis, "window", { configurable: true, value: { location: new URL("https://companion.example.test/") } });
    for (const [answer, status, error] of [
      [() => Response.json({ status: "odd" }, { headers: { "cf-ray": "ray-1" } }), 200, "Companion returned an unexpected body"],
      [() => new Response("<html>", { status: 200 }), 200, "Companion returned malformed JSON"],
      [() => new Response("bad gateway", { status: 502 }), 502, "HTTP 502"],
    ] as const) {
      dropClientLog(pendingClientLog());
      globalThis.fetch = async () => answer();
      await probeCompanion();
      const fields = pendingClientLog()[0]?.fields;
      if (fields?.phase !== "answer" || fields.status !== status || fields.error !== error || fields.route !== "/api/v1/health") {
        throw new Error(`Unexpected log entry for ${error}: ${JSON.stringify(fields)}`);
      }
      passed += 1;
    }
    dropClientLog(pendingClientLog());
    return { passed };
  } finally {
    globalThis.fetch = previousFetch;
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
}
