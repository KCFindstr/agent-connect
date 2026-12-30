import { MAX_CHECK_WORKSPACE_PATHS } from "@acr/shared-types";

import { createDemoSandboxClient } from "../../services/demoSandbox";
import { NO_TRANSPORT_CAPABILITIES } from "../../services/capabilities";
import {
  detectExternalHtmlUrls,
  isInlineHtmlPreviewHandle,
  isWhiteboardArtifact,
  isWorkspaceFileView,
} from "../../services/wireGuards";
import { createWorkspacePathCache, type WorkspacePathCheckClient } from "./workspacePathCache";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`workspacePathCache.test.ts assertion failed: ${msg}`);
}

export async function runWorkspacePathCacheTests(): Promise<{ passed: number }> {
  let passed = 0;

  // 1. Microtask coalescing & in-flight deduplication per (projectId, seatId).
  {
    const calls: Array<{ projectId: string; paths: string[]; seatId?: string }> = [];
    const client: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: async (projectId, relPaths, seatId) => {
        calls.push({ projectId, paths: [...relPaths], seatId });
        return relPaths.filter((p) => p.startsWith("src/"));
      },
    };
    const cache = createWorkspacePathCache({ ttlMs: 15_000 });
    const [a, b] = await Promise.all([
      cache.verifyPaths(client, "pod-1", ["src/main.ts", "missing.ts"]),
      cache.verifyPaths(client, "pod-1", ["./src/main.ts", "src/config.ts"]),
    ]);
    assert(calls.length === 1, `expected 1 coalesced IPC call, got ${calls.length}`);
    assert(calls[0]?.paths.length === 3, "deduplicated ./src/main.ts and src/main.ts");
    assert(a.has("src/main.ts") && !a.has("missing.ts"), "first caller received verified subset");
    assert(b.has("src/main.ts") && b.has("src/config.ts"), "second caller received verified subset");
    assert(cache.getCached("pod-1", "src/main.ts") === true, "hit cached");
    assert(cache.getCached("pod-1", "missing.ts") === false, "miss cached");
    passed += 1;
  }

  // A check left open by a dropped connection is not shared with the next one, and known results stay.
  {
    const pending: Array<(paths: string[]) => void> = [];
    const client: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: () => new Promise((resolve) => pending.push(resolve)),
    };
    const cache = createWorkspacePathCache();
    const known = cache.verifyPaths(client, "pod-1", ["src/known.ts"]);
    await Promise.resolve();
    pending[0]?.(["src/known.ts"]);
    await known;
    void cache.verifyPaths(client, "pod-1", ["src/main.ts"]);
    await Promise.resolve();
    cache.retirePending();
    const retried = cache.verifyPaths(client, "pod-1", ["src/main.ts"]);
    await Promise.resolve();
    assert(pending.length === 3, "the new connection asks for itself");
    pending[2]?.(["src/main.ts"]);
    assert((await retried).has("src/main.ts"), "and gets its own answer");
    pending[1]?.([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert(cache.getCached("pod-1", "src/main.ts") === true, "the old answer arriving last does not replace it");
    assert(cache.getCached("pod-1", "src/known.ts") === true, "known results survive");
    passed += 1;
  }

  // 2. Chunking > 32 paths into <= MAX_CHECK_WORKSPACE_PATHS batches.
  {
    const chunkSizes: number[] = [];
    const client: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: async (_projectId, relPaths) => {
        chunkSizes.push(relPaths.length);
        return [...relPaths];
      },
    };
    const cache = createWorkspacePathCache();
    const candidates = Array.from({ length: 70 }, (_, idx) => `src/file_${idx}.ts`);
    const verified = await cache.verifyPaths(client, "pod-1", candidates);
    assert(verified.size === 70, "all 70 paths verified");
    assert(
      chunkSizes.length === 3 &&
      chunkSizes[0] === MAX_CHECK_WORKSPACE_PATHS &&
      chunkSizes[1] === MAX_CHECK_WORKSPACE_PATHS &&
      chunkSizes[2] === 6,
      `unexpected chunk sizes: ${chunkSizes.join(",")}`,
    );
    passed += 1;
  }

  // 3. TTL expiration, seat isolation, capability gating, and transient error non-poisoning.
  {
    let clock = 1000;
    const state = { ipcCalls: 0, shouldFail: false };
    const getIpcCalls = (): number => state.ipcCalls;
    const client: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: async (_projectId, relPaths) => {
        state.ipcCalls += 1;
        if (state.shouldFail) throw new Error("transient");
        return relPaths.filter((p) => p === "README.md");
      },
    };
    const cache = createWorkspacePathCache({ ttlMs: 5000, now: () => clock });

    const r1 = await cache.verifyPaths(client, "pod-1", ["README.md"], "seat-a");
    assert(r1.has("README.md") && getIpcCalls() === 1, "initial lookup hits IPC");

    clock += 2000;
    const r2 = await cache.verifyPaths(client, "pod-1", ["README.md"], "seat-a");
    assert(r2.has("README.md") && getIpcCalls() === 1, "within TTL served from cache");

    // Different seat gets its own worktree-scoped lookup.
    await cache.verifyPaths(client, "pod-1", ["README.md"], "seat-b");
    assert(getIpcCalls() === 2, "distinct seatId scopes cache separately");

    clock += 4000; // past 5000ms TTL
    await cache.verifyPaths(client, "pod-1", ["README.md"], "seat-a");
    assert(getIpcCalls() === 3, "expired entry re-fetched");

    // Transient error degrades to empty set without poisoning cache.
    cache.invalidateProject("pod-1");
    state.shouldFail = true;
    const failed = await cache.verifyPaths(client, "pod-1", ["README.md"]);
    assert(failed.size === 0 && cache.getCached("pod-1", "README.md") === undefined, "transient error not cached");

    // Remote Companion (workspaceFileRead: false) makes zero IPC calls.
    const remoteClient: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: false },
      checkWorkspacePaths: async () => {
        throw new Error("should not be called");
      },
    };
    const remoteResult = await cache.verifyPaths(remoteClient, "pod-1", ["README.md"]);
    assert(remoteResult.size === 0, "remote transport short-circuits without IPC");
    passed += 1;
  }

  // 4. Demo sandbox Phase 2 bridges & runtime wire guards.
  {
    const demo = createDemoSandboxClient();
    try {
      const snapshot = await demo.getCampusSnapshot();
      const projectId = snapshot.projects[0]?.id;
      assert(projectId, "demo snapshot has a project");
      assert(demo.capabilities.workspaceFileRead === true && demo.capabilities.inlineHtmlProtocol === false, "demo capabilities");

      const checked = await demo.checkWorkspacePaths(projectId, ["src/main.ts", "../escape", "nonexistent.ts", "src", "tests/"]);
      assert(
        checked.length === 3 && checked[0] === "src/main.ts" && checked[1] === "src/" && checked[2] === "tests/",
        `demo checkWorkspacePaths returns verified files and trailing-slash directories, got ${JSON.stringify(checked)}`,
      );
      const dirView = await demo.readWorkspaceFile(projectId, "src/");
      assert(isWorkspaceFileView(dirView) && dirView.isDirectory === true && dirView.relPath === "src", "demo readWorkspaceFile recognizes directories");

      const fileView = await demo.readWorkspaceFile(projectId, "src/main.ts", { maxBytes: 40 });
      assert(isWorkspaceFileView(fileView) && fileView.truncated && !fileView.binary && typeof fileView.text === "string", "demo readWorkspaceFile truncates cleanly");

      const binaryView = await demo.readWorkspaceFile(projectId, "docs/preview.png");
      assert(isWorkspaceFileView(binaryView) && binaryView.binary && typeof binaryView.base64 === "string", "demo binary workspace file");
      const whole = await demo.readFileContent({ kind: "file", projectId, path: "docs/preview.png" });
      assert(whole.mime === "image/png" && whole.bytes.length === binaryView.byteSize, "demo reads all of a file");

      const artifact = await demo.pinGeneratedArtifact({
        projectId,
        title: "Sprint Chart",
        content: "<div>Chart</div>",
        filename: "sprint-chart.html",
      });
      assert(isWhiteboardArtifact(artifact) && artifact.provenance?.kind === "generated", "generated artifact pinned");
      const bytes = await demo.readWhiteboardArtifact(projectId, artifact.artifactId);
      assert(bytes.mime === "text/html" && new TextDecoder().decode(bytes.bytes) === "<div>Chart</div>", "pinned generated artifact readable");

      const preview = await demo.registerInlineHtmlPreview({
        projectId,
        html: "<img src='https://cdn.example.com/logo.png' />",
      });
      assert(
        isInlineHtmlPreviewHandle(preview) && preview.url === "" && preview.hasExternalUrls === true,
        "demo inline html fallback detects external urls",
      );
      assert(detectExternalHtmlUrls("<script src='//cdn.example.com/a.js'></script>") === true, "protocol-relative URL detected");
      assert(detectExternalHtmlUrls("<div>Local only</div>") === false, "local-only HTML has no external URLs");
      assert(detectExternalHtmlUrls("<svg xmlns=\"http://www.w3.org/2000/svg\"><circle r=\"4\"/></svg>") === false, "standard W3C SVG xmlns is not flagged as external URL");

      // > MAX_CHECK_WORKSPACE_PATHS rejected cleanly (daemon parity).
      let tooManyCode: string | null = null;
      try {
        await demo.checkWorkspacePaths(
          projectId,
          Array.from({ length: MAX_CHECK_WORKSPACE_PATHS + 1 }, (_, idx) => `src/f_${idx}.ts`),
        );
      } catch (err) {
        if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
          tooManyCode = err.code;
        }
      }
      assert(tooManyCode === "INVALID_INPUT", `expected INVALID_INPUT for >32 paths, got ${tooManyCode}`);

      await demo.allowArtifactExternalAssets(projectId, artifact.artifactId);
    } finally {
      demo.dispose();
    }
    passed += 1;
  }

  // 5. invalidateProject() clears stale in-flight promises so post-invalidation callers start fresh.
  {
    const resolvers: Array<(paths: string[]) => void> = [];
    const resolverCount = (): number => resolvers.length;
    const client: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: (_projectId, _relPaths) =>
        new Promise<string[]>((resolve) => {
          resolvers.push(resolve);
        }),
    };
    const cache = createWorkspacePathCache({ ttlMs: 15_000 });

    const first = cache.verifyPaths(client, "pod-1", ["src/new.ts"]);
    await Promise.resolve(); // flush microtask so first IPC is in flight
    assert(resolverCount() === 1, "first lookup is in flight");

    cache.invalidateProject("pod-1");

    const second = cache.verifyPaths(client, "pod-1", ["src/new.ts"]);
    await Promise.resolve(); // flush microtask for post-invalidation lookup
    assert(resolverCount() === 2, "post-invalidation lookup issued a fresh IPC call");

    // Stale first call returns ["src/new.ts"] (a stale positive), fresh second call returns ["src/new.ts"].
    // Invalidated first caller must receive empty set (false), never stale positives.
    resolvers[0]?.(["src/new.ts"]);
    resolvers[1]?.(["src/new.ts"]);

    const [r1, r2] = await Promise.all([first, second]);
    assert(r1.size === 0, "invalidated in-flight caller resolves to false instead of stale positive");
    assert(r2.has("src/new.ts"), "fresh post-invalidation caller got updated result");
    assert(cache.getCached("pod-1", "src/new.ts") === true, "stale completion did not overwrite fresh cache entry");

    // Per-project generation isolation: invalidating pod-a must not drop in-flight cache writes for pod-b.
    const podResolvers = new Map<string, (paths: string[]) => void>();
    const multiClient: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: (projectId) =>
        new Promise<string[]>((resolve) => {
          podResolvers.set(projectId, resolve);
        }),
    };
    const isoCache = createWorkspacePathCache({ ttlMs: 15_000 });
    const reqA = isoCache.verifyPaths(multiClient, "pod-a", ["src/a.ts"]);
    const reqB = isoCache.verifyPaths(multiClient, "pod-b", ["src/b.ts"]);
    await Promise.resolve();
    isoCache.invalidateProject("pod-a");
    podResolvers.get("pod-a")?.(["src/a.ts"]);
    podResolvers.get("pod-b")?.(["src/b.ts"]);
    const [resA, resB] = await Promise.all([reqA, reqB]);
    assert(resA.size === 0 && isoCache.getCached("pod-a", "src/a.ts") === undefined, "invalidated pod-a drops stale positive");
    assert(resB.has("src/b.ts") && isoCache.getCached("pod-b", "src/b.ts") === true, "unrelated pod-b keeps its verified cache entry");
    passed += 1;
  }

  // Folders come back with a trailing `/`: they verify like files and remember their kind.
  {
    const client: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: async (_projectId, relPaths) =>
        relPaths.flatMap((path) => (path === "src/features" ? ["src/features/"] : path === "src/main.ts" ? [path] : [])),
    };
    const kindCache = createWorkspacePathCache({ ttlMs: 15_000 });
    const verified = await kindCache.verifyPaths(client, "pod-1", ["src/features", "src/main.ts", "gone"]);
    assert(verified.has("src/features") && verified.has("src/main.ts") && !verified.has("gone"), "folder and file both verify");
    assert(kindCache.getCachedKind("pod-1", "src/features") === "directory", "folder kind cached");
    assert(kindCache.getCachedKind("pod-1", "./src/features/") === "directory", "folder kind found by an equivalent spelling");
    assert(kindCache.getCachedKind("pod-1", "src/main.ts") === "file", "file kind cached");
    assert(kindCache.getCachedKind("pod-1", "gone") === "missing", "missing kind cached");
    assert(kindCache.getCachedKind("pod-1", "never-asked") === undefined, "unknown path has no kind");
    assert(kindCache.getCachedKind("pod-1", "src/features", "seat-a") === undefined, "kinds stay scoped per seat");

    const folderView = { relPath: "src", mimeType: "inode/directory", byteSize: 0, binary: false, truncated: false, isDirectory: true };
    assert(isWorkspaceFileView(folderView), "folder view passes the wire guard");
    assert(!isWorkspaceFileView({ ...folderView, isDirectory: "yes" }), "non-boolean isDirectory is rejected");

    // On-demand absolute path kind probing caches directory vs file and avoids repeat reads.
    let probeReads = 0;
    const probeReadCount = (): number => probeReads;
    const absClient: WorkspacePathCheckClient = {
      capabilities: { ...NO_TRANSPORT_CAPABILITIES, workspaceFileRead: true },
      checkWorkspacePaths: async () => [],
      readWorkspaceFile: async (_projectId, path) => {
        probeReads += 1;
        if (path === "C:/work/assets") {
          return { relPath: "assets", mimeType: "inode/directory", byteSize: 0, binary: false, truncated: false, isDirectory: true };
        }
        return { relPath: "notes.txt", mimeType: "text/plain", byteSize: 10, binary: false, truncated: true, text: "a" };
      },
    };
    const absCache = createWorkspacePathCache({ ttlMs: 15_000 });
    assert(absCache.getCachedKind("pod-1", "C:/work/assets") === undefined, "uncached absolute path starts undefined");
    const [dirKind, dirKindDup] = await Promise.all([
      absCache.probeAbsoluteKind(absClient, "pod-1", "C:\\work\\assets"),
      absCache.probeAbsoluteKind(absClient, "pod-1", "C:/work/assets"),
    ]);
    assert(dirKind === "directory" && dirKindDup === "directory" && probeReadCount() === 1, "concurrent absolute folder probes coalesce and resolve directory");
    assert(absCache.getCachedKind("pod-1", "C:/work/assets") === "directory", "probed absolute folder kind is cached");
    const fileKind = await absCache.probeAbsoluteKind(absClient, "pod-1", "C:/work/notes.txt");
    assert(fileKind === "file" && absCache.getCachedKind("pod-1", "C:/work/notes.txt") === "file" && probeReadCount() === 2, "probed absolute file kind is cached");
    passed += 1;
  }

  return { passed };
}
