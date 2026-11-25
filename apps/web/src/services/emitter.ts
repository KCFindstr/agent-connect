import type { DaemonClientEvent, DaemonClientListener } from "./types";

/** Minimal synchronous fan-out used by every transport's `subscribe()`. */
export class ClientEventEmitter {
  private readonly listeners = new Set<DaemonClientListener>();

  subscribe(listener: DaemonClientListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: DaemonClientEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("[daemon-client] listener failed", error);
      }
    }
  }

  get size(): number {
    return this.listeners.size;
  }

  clear(): void {
    this.listeners.clear();
  }
}
