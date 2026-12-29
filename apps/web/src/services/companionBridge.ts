/**
 * Remote Companion HTTP primitives.
 *
 * Trust boundary (P0-04):
 *   · The backend origin is never taken from a URL parameter or from storage. Production Companion
 *     is pinned to this page's HTTPS origin or its private IPv4 HTTP origin.
 *   · Every request is same-origin, refuses redirects (`redirect: "error"`), and re-asserts the final
 *     response origin, so a 3xx can never move credentials or approval data elsewhere.
 *   · The per-session `X-ACR-CSRF` token lives in module memory only: never `sessionStorage` or
 *     `localStorage`. A reload therefore drops write authority until the device re-authenticates.
 *   · `401` clears that memory and notifies listeners so the UI returns to the lock screen.
 *
 * The `DaemonClient` built on top lives in `companionClient.ts`.
 */
import type { CompanionHttpContract, EnrollDeviceRequest, RejectionCode } from "@acr/shared-types";

import { DaemonClientError, isCoreRejection, toDaemonClientError } from "./errors";
import { traceRequest } from "./clientLog";
import type { Guard } from "./wireGuards";
import { isCompanionHealth, isEnrollResponse } from "./wireGuards";

/** Header verified by `CompanionAuthService::verify_mutation_origin_and_csrf` (`x-acr-csrf`). */
export const COMPANION_CSRF_HEADER = "X-ACR-CSRF";
const PROBE_TIMEOUT_MS = 4500;

export type HttpMethod = "GET" | "POST" | "PUT" | "DELETE";

// ── Session-bound memory (never persisted) ──────────────────────────────────

let csrfToken: string | null = null;
/** Monotonic credential generation bumped whenever the session write key is cleared or replaced (P1 #1). */
let credGen = 0;
/** Exact `Error` instances whose `401` actually invalidated the active credential generation (P2 #1). */
const triggeringUnauthorizedErrors = new WeakSet<Error>();
const unauthorizedListeners = new Set<() => void>();
const credentialChangeListeners = new Set<() => void>();

/** True while this page holds the per-session CSRF token needed for mutations. */
export function hasCompanionWriteKey(): boolean {
  return csrfToken !== null;
}

/** Monotonic credential generation bumped whenever the Companion session key is cleared or replaced. */
export function getCompanionCredGen(): number {
  return credGen;
}

/** True ONLY for the exact `Error` instance whose `401` triggered credential invalidation (P2 #1). */
export function isTriggeringUnauthorizedError(error: unknown): boolean {
  return error instanceof Error && triggeringUnauthorizedErrors.has(error);
}

function notifyUnauthorized(): void {
  for (const listener of unauthorizedListeners) {
    try {
      listener();
    } catch (error) {
      console.error("[companion] unauthorized listener failed", error);
    }
  }
}

/** Forget the in-memory session material (sign-out, revocation, `401`) and retire active transports. */
export function clearCompanionSession(): void {
  csrfToken = null;
  credGen += 1;
  notifyUnauthorized();
}

/** Notified whenever the daemon rejects this session (`401`), manual sign-out runs, or the write key is missing. */
export function onCompanionUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

/** Notified whenever enrollment replaces the session credentials so active transports retire old sockets/caches. */
export function onCompanionCredentialChange(listener: () => void): () => void {
  credentialChangeListeners.add(listener);
  return () => {
    credentialChangeListeners.delete(listener);
  };
}

function signalUnauthorized(expectedCredGen?: number): boolean {
  // Ignore delayed 401s from requests dispatched under a superseded credential generation (P1 #1).
  if (expectedCredGen !== undefined && expectedCredGen !== credGen) return false;
  clearCompanionSession();
  return true;
}

function signalCredentialChange(): void {
  for (const listener of credentialChangeListeners) {
    try {
      listener();
    } catch (error) {
      console.error("[companion] credential change listener failed", error);
    }
  }
}

// ── Origin pinning ──────────────────────────────────────────────────────────

export function isPrivateLanHost(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  const [a, b = 0] = parts.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The page's own HTTPS or private IPv4 HTTP origin. Loopback dev HTTP stays separate. */
export function pinnedCompanionOrigin(): string | null {
  if (typeof window === "undefined") return null;
  const { protocol, hostname, origin } = window.location;
  if (!origin || origin === "null") return null;
  return protocol === "https:" || (protocol === "http:" && isPrivateLanHost(hostname)) ? origin : null;
}

function requirePinnedOrigin(): string {
  const origin = pinnedCompanionOrigin();
  if (!origin) throw new DaemonClientError("FORBIDDEN", "Open Remote Companion using its LAN or HTTPS address");
  return origin;
}

/** Throws unless the final response URL is still on the pinned origin (defence in depth). */
function assertSameOrigin(response: Response, origin: string): void {
  if (response.redirected || response.type === "opaqueredirect") {
    throw new DaemonClientError("FORBIDDEN", "Companion responses may not redirect");
  }
  if (!response.url) return;
  let responseOrigin: string;
  try {
    responseOrigin = new URL(response.url).origin;
  } catch {
    throw new DaemonClientError("FORBIDDEN", "Companion response URL is malformed");
  }
  if (responseOrigin !== origin) throw new DaemonClientError("FORBIDDEN", "Companion response came from another origin");
}

export function safeJson(text: string): unknown {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    return undefined;
  }
}

const STATUS_CODES: Readonly<Record<number, RejectionCode>> = {
  400: "INVALID_INPUT",
  401: "UNAUTHORIZED",
  403: "FORBIDDEN",
  404: "NOT_FOUND",
  409: "CONFLICT",
};

export interface CompanionResponse<T> {
  status: number;
  body: T;
}

export interface CompanionRequestOptions<T> {
  method: HttpMethod;
  path: string;
  /** The path without ids, for the developer log. */
  route?: string;
  body?: unknown;
  attachment?: { name: string; bytes: Uint8Array };
  attachmentResponse?: boolean;
  validate: Guard<T>;
  /** Mutations need the in-memory CSRF token; enrollment is the one POST that creates it. */
  needsCsrf?: boolean;
  signal?: AbortSignal;
  expectedDaemonEpoch?: number;
}

function serializeJsonStrict(body: unknown): string {
  return JSON.stringify(body, (_key, value: unknown) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new DaemonClientError("INVALID_INPUT", "Request body contains a non-finite number");
    }
    return value;
  });
}

/** One same-origin, redirect-refusing JSON request with ingress validation. */
export async function companionRequest<T>(options: CompanionRequestOptions<T>): Promise<CompanionResponse<T>> {
  const origin = requirePinnedOrigin();
  if (!options.path.startsWith("/") || options.path.startsWith("//") || options.path.startsWith("/\\")) {
    throw new DaemonClientError("FORBIDDEN", "Companion request path must be origin-relative");
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(options.path, `${origin}/`);
  } catch {
    throw new DaemonClientError("FORBIDDEN", "Companion request path is malformed");
  }
  if (targetUrl.origin !== origin) {
    throw new DaemonClientError("FORBIDDEN", "Companion request must stay on the pinned origin");
  }
  const needsCsrf = options.needsCsrf ?? options.method !== "GET";
  const headers: Record<string, string> = { Accept: options.attachmentResponse ? "*/*" : "application/json" };
  const serializedBody = options.attachment ? Uint8Array.from(options.attachment.bytes) :
    options.body === undefined ? undefined : serializeJsonStrict(options.body);
  if (options.attachment) {
    headers["Content-Type"] = "application/octet-stream";
    headers["X-ACR-Attachment-Name"] = encodeURIComponent(options.attachment.name);
  } else if (serializedBody !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (needsCsrf && options.expectedDaemonEpoch !== undefined) {
    headers["X-ACR-Daemon-Epoch"] = String(options.expectedDaemonEpoch);
  }
  const requestCredGen = credGen;
  if (needsCsrf) {
    if (csrfToken === null) {
      const triggered = signalUnauthorized(requestCredGen);
      if (!triggered) {
        throw new DaemonClientError("CONFLICT", "Companion credentials changed before request could be sent");
      }
      const err = new DaemonClientError("UNAUTHORIZED", "This tab has no Companion write key: unlock again");
      triggeringUnauthorizedErrors.add(err);
      throw err;
    }
    headers[COMPANION_CSRF_HEADER] = csrfToken;
  }
  const route = options.route ?? options.path.split("?", 1)[0]!.split("/").slice(0, 4).join("/");
  // A failed report would only bring another one.
  const trace = route === "/api/v1/dev-log/report" ? null : traceRequest(options.method, route);
  let response: Response;
  try {
    // Use `mode: "cors"` after strict pre-send origin validation so Firefox does not send `Origin: null`
    // under `mode: "same-origin"` + `referrerPolicy: "no-referrer"` on `POST` mutations.
    response = await fetch(targetUrl.toString(), {
      method: options.method,
      headers,
      mode: "cors",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: options.signal,
      body: serializedBody,
    });
  } catch (error) {
    trace?.failed(error, "send");
    throw toDaemonClientError(error);
  }
  assertSameOrigin(response, origin);
  const facts = { status: response.status, cfRay: response.headers.get("cf-ray") };
  /** Reaches the user as a plain "could not finish", so the log keeps what was wrong. */
  const unexpected = (reason: string, message = reason): DaemonClientError => {
    trace?.failed(reason, "answer", facts);
    return new DaemonClientError("SERVICE_UNAVAILABLE", message);
  };
  const binary = options.attachmentResponse && response.ok;
  let text = "";
  if (!binary) {
    try {
      text = await response.text();
    } catch (error) {
      trace?.failed(error, "read", facts);
      throw error;
    }
  }
  let parsed: unknown = text ? safeJson(text) : undefined;
  if (response.status === 401) {
    const triggered = signalUnauthorized(requestCredGen);
    // Only the exact triggering 401 remains `UNAUTHORIZED`; delayed duplicate 401s map to `CONFLICT` at the bridge (P2 #2).
    if (!triggered) {
      throw new DaemonClientError("CONFLICT", "Superseded Companion session returned HTTP 401");
    }
    const err = new DaemonClientError("UNAUTHORIZED", isCoreRejection(parsed) ? parsed.message : "Companion session expired or revoked");
    triggeringUnauthorizedErrors.add(err);
    throw err;
  }
  if (!response.ok) {
    if (isCoreRejection(parsed)) throw new DaemonClientError(parsed.code, parsed.message, true);
    const code = STATUS_CODES[response.status];
    throw code === undefined ? unexpected(`HTTP ${response.status}`) : new DaemonClientError(code, `HTTP ${response.status}`);
  }
  if (options.expectedDaemonEpoch !== undefined &&
    response.headers.get("x-acr-daemon-epoch") !== String(options.expectedDaemonEpoch)) {
    throw new DaemonClientError("CONFLICT", "Companion history was superseded by a newer daemon session");
  }
  if (binary) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      trace?.failed(error, "read", facts);
      throw error;
    }
    parsed = { mime: response.headers.get("x-acr-attachment-mime"), bytes };
  }
  if (text && parsed === undefined) throw unexpected("Companion returned malformed JSON");
  if (!options.validate(parsed)) {
    throw unexpected("Companion returned an unexpected body", `Companion returned an unexpected ${options.method} ${options.path} body`);
  }
  return { status: response.status, body: parsed };
}

/** `GET /api/v1/health` on the pinned origin with a short timeout. */
export async function probeCompanion(): Promise<boolean> {
  if (!pinnedCompanionOrigin()) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    await companionRequest({ method: "GET", path: "/api/v1/health", validate: isCompanionHealth, needsCsrf: false, signal: controller.signal });
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function installWriteKey(token: string): void {
  if (token === csrfToken) return;
  csrfToken = token;
  credGen += 1;
  signalCredentialChange();
}

export async function verifyCompanionSession(): Promise<boolean> {
  const generation = credGen;
  try {
    const { body } = await companionRequest({ method: "POST", path: "/api/v1/auth/session", validate: isEnrollResponse, needsCsrf: false });
    if (credGen !== generation) return hasCompanionWriteKey();
    installWriteKey(body.csrfToken);
    return true;
  } catch {
    return false;
  }
}

export async function signOutCompanionSession(): Promise<void> {
  const generation = credGen;
  try {
    await companionRequest({ method: "POST", path: "/api/v1/auth/logout", validate: (value): value is undefined => value === undefined });
  } catch (error) {
    if (toDaemonClientError(error).code !== "UNAUTHORIZED") throw error;
  }
  if (generation === credGen) clearCompanionSession();
}

type EnrollRoute = CompanionHttpContract["POST /api/v1/auth/enroll"];

/** Pair this browser with the daemon; the returned CSRF token is kept in memory only. */
export async function enrollCompanionDevice(request: EnrollDeviceRequest): Promise<EnrollRoute["response"]> {
  const body: EnrollRoute["request"] = request;
  const { body: response } = await companionRequest({
    method: "POST",
    path: "/api/v1/auth/enroll",
    body,
    validate: isEnrollResponse,
    needsCsrf: false,
  });
  installWriteKey(response.csrfToken);
  return response;
}
