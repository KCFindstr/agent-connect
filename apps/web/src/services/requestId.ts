import type { ClientRequestId } from "@agc/shared-types";

let fallbackSequence = 0;

/** Random v4-style id; uses `crypto.randomUUID` where the context is secure. */
export function randomId(prefix: string): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") return `${prefix}-${cryptoApi.randomUUID()}`;
  fallbackSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${fallbackSequence.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Idempotency key for every mutation (`clientRequestId`). */
export function newClientRequestId(): ClientRequestId {
  return randomId("crq");
}
