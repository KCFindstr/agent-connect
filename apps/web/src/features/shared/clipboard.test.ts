import { copyText } from "./clipboard";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`clipboard: ${message}`);
}

class FakeNode {
  className = "";
  value = "";
  textContent = "";
  readonly children: FakeNode[] = [];
  append(...nodes: FakeNode[]): void {
    this.children.push(...nodes);
  }
  remove(): void {}
  setAttribute(): void {}
  addEventListener(): void {}
  focus(): void {}
  select(): void {}
  setSelectionRange(): void {}
  showModal(): void {}
}

/** A page whose clipboard accepts or refuses copies, and the texts it offered to copy by hand. */
function installPage(accepts: boolean): { copied: string[]; startedInTap: () => boolean; offered: string[]; restore: () => void } {
  const copied: string[] = [];
  const offered: string[] = [];
  let inTap = true;
  let started = false;
  queueMicrotask(() => {
    inTap = false;
  });
  const refuse = (): Promise<never> => Promise.reject(new Error("NotAllowedError"));
  class FakeClipboardItem {
    constructor(readonly data: Record<string, Promise<Blob>>) {}
  }
  const page: Record<string, unknown> = {
    navigator: {
      clipboard: {
        writeText: (text: string) => (accepts ? Promise.resolve(void copied.push(text)) : refuse()),
        write: async ([item]: FakeClipboardItem[]) => {
          started = inTap;
          const blob = await item!.data["text/plain"]!;
          if (!accepts) return refuse();
          copied.push(await blob.text());
        },
      },
    },
    ClipboardItem: FakeClipboardItem,
    HTMLElement: FakeNode,
    document: {
      activeElement: null,
      body: new FakeNode(),
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const node = new FakeNode();
        if (tag === "dialog") node.showModal = () => void offered.push(node.children[0]!.children[0]!.value);
        return node;
      },
      execCommand: () => false,
    },
  };
  const before = Object.keys(page).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  return {
    copied,
    startedInTap: () => started,
    offered,
    restore: () => {
      for (const [key, descriptor] of before) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

const later = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), 5));

export async function runClipboardTests(): Promise<{ passed: number }> {
  let passed = 0;
  const group = async (accepts: boolean, run: (page: ReturnType<typeof installPage>) => Promise<void>): Promise<void> => {
    const page = installPage(accepts);
    try {
      await run(page);
      passed += 1;
    } finally {
      page.restore();
    }
  };

  await group(true, async (page) => {
    assert(await copyText("code"), "a copy that worked says so");
    assert(page.copied.join() === "code" && page.offered.length === 0, "the text is on the clipboard");
  });

  await group(true, async (page) => {
    assert(await copyText(later("conversation")), "text that loads first is copied");
    assert(page.startedInTap() && page.copied.join() === "conversation", "the copy starts during the tap, not after loading");
  });

  await group(false, async (page) => {
    assert(!(await copyText("code")) && !(await copyText(later("conversation"))), "a refused copy says so");
    assert(page.offered.join() === "code,conversation", "a refused copy offers the text to copy by hand");
  });

  await group(true, async (page) => {
    assert(!(await copyText(later(null))) && page.copied.length === 0 && page.offered.length === 0, "nothing to copy stays quiet");
    const failure = await copyText(later(null).then(() => Promise.reject(new Error("load failed")))).then(() => null, (error: Error) => error.message);
    assert(failure === "load failed" && page.offered.length === 0, "a load failure reaches the caller");
  });

  return { passed };
}
