/**
 * Unit tests for desktop native fullscreen store, event payload validation, concurrency guard,
 * error recovery, and browser/demo transport capability gating.
 */
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { NO_TRANSPORT_CAPABILITIES } from "../../services/capabilities";
import { useGuildStore } from "../../stores";
import {
  parseWindowFullscreenPayload,
  useWindowFullscreenStore,
  type WindowFullscreenClient,
} from "./windowFullscreen";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`windowFullscreen.test.ts assertion failed: ${msg}`);
}

export async function runWindowFullscreenTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Runtime payload parser validates without casts and rejects malformed inputs.
  {
    assert(parseWindowFullscreenPayload(true) === true, "accepts bare boolean true");
    assert(parseWindowFullscreenPayload(false) === false, "accepts bare boolean false");
    assert(parseWindowFullscreenPayload({ fullscreen: true }) === true, "accepts object fullscreen true");
    assert(parseWindowFullscreenPayload({ fullscreen: false }) === false, "accepts object fullscreen false");
    for (const bad of [null, undefined, "true", 1, [], {}, { fullscreen: "yes" }, { fullscreen: 1 }]) {
      assert(parseWindowFullscreenPayload(bad) === null, `rejects malformed payload: ${JSON.stringify(bad)}`);
    }
    passed += 1;
  }

  // 2. Store refresh, setFullscreen, toggle, and external OS sync stay authoritative.
  {
    useWindowFullscreenStore.getState().reset();
    let nativeState = true;
    const setCalls: boolean[] = [];
    const mockClient: WindowFullscreenClient = {
      getWindowFullscreen: async () => nativeState,
      setWindowFullscreen: async (next) => {
        setCalls.push(next);
        nativeState = next;
        return nativeState;
      },
    };

    const initial = await useWindowFullscreenStore.getState().refresh(mockClient);
    assert(initial === true && useWindowFullscreenStore.getState().fullscreen === true, "refresh hydrates true state");

    const exited = await useWindowFullscreenStore.getState().toggle(mockClient);
    assert(exited === false && useWindowFullscreenStore.getState().fullscreen === false, "toggle exits fullscreen");
    assert(setCalls.length === 1 && setCalls[0] === false, "setWindowFullscreen called with false");

    useWindowFullscreenStore.getState().applyExternal(true);
    assert(useWindowFullscreenStore.getState().fullscreen === true, "external OS shortcut sync updates state immediately");

    const enteredAgain = await useWindowFullscreenStore.getState().setFullscreen(false, mockClient);
    assert(enteredAgain === false && useWindowFullscreenStore.getState().fullscreen === false, "explicit setFullscreen updates state");
    assert(useWindowFullscreenStore.getState().pending === false, "pending clears after completion");
    passed += 1;
  }

  // 3. Concurrent toggles are serialized while a fullscreen transition is in flight.
  {
    useWindowFullscreenStore.getState().reset();
    const deferred: { release: (() => void) | null } = { release: null };
    let calls = 0;
    const slowClient: WindowFullscreenClient = {
      getWindowFullscreen: async () => false,
      setWindowFullscreen: (next) => {
        calls += 1;
        return new Promise<boolean>((resolve) => {
          deferred.release = () => resolve(next);
        });
      },
    };

    const first = useWindowFullscreenStore.getState().setFullscreen(true, slowClient);
    assert(useWindowFullscreenStore.getState().pending === true, "pending is true while IPC is in flight");
    const second = await useWindowFullscreenStore.getState().setFullscreen(false, slowClient);
    assert(calls === 1 && second === false, "duplicate call during pending transition is ignored");
    assert(deferred.release !== null, "first transition registered resolver");
    deferred.release();
    assert((await first) === true && useWindowFullscreenStore.getState().fullscreen === true, "in-flight call resolves cleanly");
    assert(useWindowFullscreenStore.getState().pending === false, "pending clears after in-flight call finishes");
    passed += 1;
  }

  // 4. Failed fullscreen IPC clears pending and reconciles against live OS state.
  {
    useWindowFullscreenStore.getState().reset();
    useWindowFullscreenStore.getState().applyExternal(false);
    const failingClient: WindowFullscreenClient = {
      getWindowFullscreen: async () => false,
      setWindowFullscreen: async () => {
        throw new Error("OS refused fullscreen");
      },
    };
    const result = await useWindowFullscreenStore.getState().setFullscreen(true, failingClient);
    assert(result === false && useWindowFullscreenStore.getState().fullscreen === false, "failed transition keeps live OS state");
    assert(useWindowFullscreenStore.getState().pending === false, "failed transition clears pending flag");
    passed += 1;
  }

  // 5. Browser / demo transport hides native fullscreen capability and handles calls gracefully.
  {
    assert(NO_TRANSPORT_CAPABILITIES.windowFullscreen === false, "default capabilities disable native fullscreen");
    const demo = createDemoSandboxClient();
    try {
      assert(demo.capabilities.windowFullscreen === false, "demo sandbox disables native fullscreen capability");
      assert((await demo.getWindowFullscreen()) === false, "demo getWindowFullscreen resolves false");
      let rejected = false;
      try {
        await demo.setWindowFullscreen(true);
      } catch {
        rejected = true;
      }
      assert(rejected, "demo setWindowFullscreen rejects cleanly when invoked directly");
    } finally {
      demo.dispose();
    }

    const prevCaps = useGuildStore.getState().capabilities;
    useGuildStore.setState({ capabilities: { ...prevCaps, windowFullscreen: false } });
    try {
      useWindowFullscreenStore.getState().applyExternal(true);
      assert((await useWindowFullscreenStore.getState().refresh()) === false, "unsupported refresh resets to false");
      assert((await useWindowFullscreenStore.getState().setFullscreen(true)) === false, "unsupported setFullscreen no-ops safely");
    } finally {
      useGuildStore.setState({ capabilities: prevCaps });
      useWindowFullscreenStore.getState().reset();
    }
    passed += 1;
  }

  return { passed };
}
