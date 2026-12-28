/** Behavioral tests for `createSeatActions().interruptSeat`: a stop only reaches the turn it was meant for. */
import type { ApprovalRecord, InterruptTurnPayload, SeatRuntimeSnapshot } from "@acr/shared-types";

import type { DaemonClient } from "../../services";
import { DaemonClientError } from "../../services";
import { createDemoSandboxClient } from "../../services/demoSandbox";
import { SEAT_CLAUDE } from "../../services/demo/constants";
import { canInterrupt } from "../../features/inspector/seatStopTarget";
import { useGuildStore } from "../guildStore";
import { installClient } from "./support";

function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(`seatActions.test: ${message}`);
}

function makeApproval(childId: string | null, turnId: string | null): ApprovalRecord {
  return {
    approvalId: `appr-${childId ?? "lead"}`,
    seatId: SEAT_CLAUDE,
    childId,
    daemonEpoch: 1,
    connGen: 1,
    nativeRequestId: "nat-1",
    threadId: null,
    turnId,
    itemId: null,
    title: "Tool approval",
    canonicalPayload: "{}",
    payloadByteLen: 2,
    canonicalActionDigest: "digest",
    cwd: null,
    riskClass: "medium",
    allowedChoices: ["allow_once", "reject_once"],
    state: "pending",
    chosen: null,
    decidedBy: null,
    createdAt: "2026-01-01T00:00:00Z",
    expiresAt: null,
  };
}

export async function runSeatActionsTests(): Promise<{ passed: number }> {
  let passed = 0;
  const previousState = useGuildStore.getState();
  const baseDemo = createDemoSandboxClient();
  const demoSnapshot = await baseDemo.getCampusSnapshot();

  try {
    // 1) Autonomous wake stop binds `expectedTurnId` to `activeAutonomousTurnId` and a delayed
    //    delivery after rollover to a human turn is rejected cleanly without retrying onto H.
    {
      const seatId = SEAT_CLAUDE;
      let liveBackendTurnId: string | null = "claude-wake-42";
      let userPaused = false;
      const received: Array<{ expectedTurnId: string | null | undefined; clientRequestId?: string }> = [];
      let releaseDelayedInterrupt!: () => void;
      const delayedGate = new Promise<void>((resolve) => {
        releaseDelayedInterrupt = resolve;
      });

      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        interruptTurn: async (req) => {
          received.push({ expectedTurnId: req.expectedTurnId, clientRequestId: req.clientRequestId });
          await delayedGate;
          if (req.expectedTurnId !== null && req.expectedTurnId !== undefined && req.expectedTurnId !== liveBackendTurnId) {
            throw new DaemonClientError("CONFLICT", "expected_turn_id does not match seat's currently active turn");
          }
          userPaused = true;
          return { interrupted: true };
        },
      };

      const wakeRuntime: SeatRuntimeSnapshot = {
        ...demoSnapshot.runtimes.find((r) => r.seatId === seatId)!,
        transport: "connected",
        binding: "bound",
        userPaused: false,
        activeOperation: null,
        activeAutonomousTurnId: "claude-wake-42",
        derivedAnimation: "running_turn",
        pendingApprovals: [],
      };
      assert(canInterrupt(wakeRuntime, true, "full"), "autonomous wake must be interruptible in full mode");

      installClient(client, () => undefined);
      useGuildStore.setState({
        transportMode: "tauri",
        hydration: "ready",
        capabilities: { ...previousState.capabilities, interruptTurn: true, runtimeDetail: "full" },
        snapshot: {
          ...demoSnapshot,
          runtimes: demoSnapshot.runtimes.map((r) => (r.seatId === seatId ? wakeRuntime : r)),
        },
      });

      const stopPromise = useGuildStore.getState().interruptSeat(seatId);
      liveBackendTurnId = "human-turn-99";
      releaseDelayedInterrupt();
      await stopPromise;

      assert(received.length === 1, `expected 1 interrupt RPC, got ${received.length}`);
      assert(
        received[0]?.expectedTurnId === "claude-wake-42",
        `autonomous wake interrupt must bind W, got ${String(received[0]?.expectedTurnId)}`,
      );
      assert(!userPaused, "delayed wake stop must not pause or interrupt later human turn H");
      passed += 1;
    }

    // 2) Lead approval arrives before chat (`activeAutonomousTurnId: null`, lead approval `turnId: "wake-appr-W"`):
    //    stop binds W and delayed arrival after human turn H takes over is rejected without pausing H.
    {
      const seatId = SEAT_CLAUDE;
      let liveBackendTurnId: string | null = "wake-appr-W";
      let userPaused = false;
      const received: Array<string | null | undefined> = [];
      let releaseDelayed!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseDelayed = resolve;
      });
      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        interruptTurn: async (req) => {
          received.push(req.expectedTurnId);
          await gate;
          if (req.expectedTurnId !== null && req.expectedTurnId !== undefined && req.expectedTurnId !== liveBackendTurnId) {
            throw new DaemonClientError("CONFLICT", "expected_turn_id mismatch");
          }
          userPaused = true;
          return { interrupted: true };
        },
      };
      const approvalFirstRuntime: SeatRuntimeSnapshot = {
        ...demoSnapshot.runtimes.find((r) => r.seatId === seatId)!,
        transport: "connected",
        binding: "bound",
        userPaused: false,
        activeOperation: null,
        activeAutonomousTurnId: null,
        derivedAnimation: "awaiting_approval",
        pendingApprovals: [makeApproval(null, "wake-appr-W")],
      };
      assert(canInterrupt(approvalFirstRuntime, true, "full"), "approval-first wake with turnId is interruptible");
      installClient(client, () => undefined);
      useGuildStore.setState({
        transportMode: "tauri",
        hydration: "ready",
        capabilities: { ...previousState.capabilities, interruptTurn: true, runtimeDetail: "full" },
        snapshot: {
          ...demoSnapshot,
          runtimes: demoSnapshot.runtimes.map((r) => (r.seatId === seatId ? approvalFirstRuntime : r)),
        },
      });

      const stopPromise = useGuildStore.getState().interruptSeat(seatId);
      liveBackendTurnId = "human-turn-H";
      releaseDelayed();
      await stopPromise;

      assert(received.length === 1 && received[0] === "wake-appr-W", `expected wake-appr-W, got ${String(received[0])}`);
      assert(!userPaused, "delayed approval-first wake stop must not pause later human turn H");
      passed += 1;
    }

    // 3) Full runtime mode refuses untargeted stops when no operation or reliable lead turnId exists
    //    (including bare animation, turnId-less lead approval, or subagent-only approval).
    {
      const seatId = SEAT_CLAUDE;
      let calls = 0;
      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        interruptTurn: async () => {
          calls += 1;
          return { interrupted: true };
        },
      };
      installClient(client, () => undefined);

      for (const badRuntime of [
        {
          ...demoSnapshot.runtimes.find((r) => r.seatId === seatId)!,
          transport: "connected" as const,
          binding: "bound" as const,
          userPaused: false,
          activeOperation: null,
          activeAutonomousTurnId: null,
          derivedAnimation: "running_turn" as const,
          pendingApprovals: [],
        },
        {
          ...demoSnapshot.runtimes.find((r) => r.seatId === seatId)!,
          transport: "connected" as const,
          binding: "bound" as const,
          userPaused: false,
          activeOperation: null,
          activeAutonomousTurnId: null,
          derivedAnimation: "awaiting_approval" as const,
          pendingApprovals: [makeApproval(null, null)],
        },
        {
          ...demoSnapshot.runtimes.find((r) => r.seatId === seatId)!,
          transport: "connected" as const,
          binding: "bound" as const,
          userPaused: false,
          activeOperation: null,
          activeAutonomousTurnId: null,
          derivedAnimation: "awaiting_approval" as const,
          pendingApprovals: [makeApproval("sub-1", "child-turn-9")],
        },
      ]) {
        assert(!canInterrupt(badRuntime, true, "full"), "untargeted state must not enable interrupt");
        useGuildStore.setState({
          transportMode: "tauri",
          hydration: "ready",
          capabilities: { ...previousState.capabilities, interruptTurn: true, runtimeDetail: "full" },
          snapshot: {
            ...demoSnapshot,
            runtimes: demoSnapshot.runtimes.map((r) => (r.seatId === seatId ? badRuntime : r)),
          },
        });
        await useGuildStore.getState().interruptSeat(seatId);
      }
      assert(calls === 0, `full runtime must send 0 untargeted stop RPCs, got ${calls}`);
      passed += 1;
    }

    // 4) Active human operation continues to bind `activeOperation.harnessTurnId`.
    {
      const seatId = SEAT_CLAUDE;
      const received: InterruptTurnPayload[] = [];
      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        interruptTurn: async (req) => {
          received.push(req);
          return { interrupted: true };
        },
      };
      const humanRuntime: SeatRuntimeSnapshot = {
        ...demoSnapshot.runtimes.find((r) => r.seatId === seatId)!,
        transport: "connected",
        binding: "bound",
        userPaused: false,
        activeAutonomousTurnId: null,
        activeOperation: {
          opId: "op-human-99",
          seatId,
          clientRequestId: "req-h",
          kind: "user_prompt",
          state: "accepted",
          harnessTurnId: "human-turn-99",
          daemonEpoch: 1,
          summary: "Working",
          createdAt: "2026-01-01T00:00:00Z",
          terminalAt: null,
        },
        derivedAnimation: "running_turn",
        pendingApprovals: [],
      };
      installClient(client, () => undefined);
      useGuildStore.setState({
        transportMode: "tauri",
        hydration: "ready",
        capabilities: { ...previousState.capabilities, interruptTurn: true, runtimeDetail: "full" },
        snapshot: {
          ...demoSnapshot,
          runtimes: demoSnapshot.runtimes.map((r) => (r.seatId === seatId ? humanRuntime : r)),
        },
      });
      await useGuildStore.getState().interruptSeat(seatId);
      assert(received.length === 1 && received[0]?.expectedTurnId === "human-turn-99", `expected human-turn-99, got ${String(received[0]?.expectedTurnId)}`);

      // The user writes to a subagent while the main chat is idle: the main chat sends no stop, and the
      // seat's own controls stop that subagent on its thread instead of the lead.
      const targetThread = { kind: "child", childId: "c1", nativeThreadId: "c1" } as const;
      const childRuntime: SeatRuntimeSnapshot = {
        ...humanRuntime,
        activeOperation: { ...humanRuntime.activeOperation!, kind: "subagent_direct_turn", harnessTurnId: "child-turn", targetThread },
      };
      useGuildStore.setState({
        snapshot: { ...demoSnapshot, runtimes: demoSnapshot.runtimes.map((r) => (r.seatId === seatId ? childRuntime : r)) },
        pendingSubmitByThread: { [seatId]: { startedAt: "2026-01-01T00:00:00Z", seatId, sawActiveOp: true } },
      });
      await useGuildStore.getState().interruptSeat(seatId, { kind: "seat" });
      assert(received.length === 1, "the idle main chat must not stop a subagent's turn");
      await useGuildStore.getState().interruptSeat(seatId);
      assert(
        received.length === 2 && JSON.stringify(received[1]?.threadScope) === JSON.stringify(targetThread) && received[1]?.expectedTurnId === "child-turn",
        "the seat's stop names the subagent's thread",
      );
      assert(seatId in useGuildStore.getState().pendingSubmitByThread, "stopping a subagent keeps the main chat's pending prompt");
      passed += 1;
    }

    // 5) A prompt that is still starting has no turn ID. Its stop names the operation, a retry after a
    //    failed send keeps target and request ID, and a late one is refused once the next prompt runs.
    {
      const seatId = SEAT_CLAUDE;
      let liveOperationId = "op-starting";
      let offline = true;
      let stopped = 0;
      const received: Array<Pick<InterruptTurnPayload, "expectedOperationId" | "expectedTurnId" | "clientRequestId">> = [];
      const client: DaemonClient = {
        ...baseDemo,
        subscribe: () => () => undefined,
        dispose: () => undefined,
        interruptTurn: async ({ expectedOperationId, expectedTurnId, clientRequestId }) => {
          received.push({ expectedOperationId, expectedTurnId, clientRequestId });
          if (offline) throw new DaemonClientError("SERVICE_UNAVAILABLE", "offline");
          if (expectedOperationId !== liveOperationId) throw new DaemonClientError("CONFLICT", "the prompt is over");
          stopped += 1;
          return { interrupted: true };
        },
      };
      const show = (opId: string): void => {
        useGuildStore.setState({
          transportMode: "tauri",
          hydration: "ready",
          capabilities: { ...previousState.capabilities, interruptTurn: true, runtimeDetail: "full" },
          snapshot: {
            ...demoSnapshot,
            runtimes: demoSnapshot.runtimes.map((r) =>
              r.seatId === seatId
                ? {
                    ...r,
                    transport: "connected",
                    binding: "bound",
                    userPaused: false,
                    activeAutonomousTurnId: null,
                    activeOperation: {
                      opId,
                      seatId,
                      clientRequestId: `req-${opId}`,
                      kind: "user_prompt",
                      state: "dispatching",
                      harnessTurnId: null,
                      daemonEpoch: 1,
                      summary: null,
                      createdAt: "2026-01-01T00:00:00Z",
                      terminalAt: null,
                    },
                    pendingApprovals: [],
                  }
                : r,
            ),
          },
        });
      };
      installClient(client, () => undefined);
      show("op-starting");
      const { interruptSeat } = useGuildStore.getState();
      await interruptSeat(seatId);
      offline = false;
      liveOperationId = "op-next";
      await interruptSeat(seatId);
      const [first, retry] = received;
      assert(
        received.length === 2 && first?.expectedOperationId === "op-starting" && first.expectedTurnId === null,
        "a stop for a starting prompt names its operation",
      );
      assert(
        retry?.expectedOperationId === "op-starting" && retry.clientRequestId === first?.clientRequestId,
        "a retry keeps its target and request ID",
      );
      assert(stopped === 0, "a late stop must not reach the next prompt");

      show("op-next");
      await interruptSeat(seatId);
      assert(
        stopped === 1 && received[2]?.expectedOperationId === "op-next" && received[2].clientRequestId !== first?.clientRequestId,
        "the next prompt gets its own stop",
      );
      passed += 1;
    }

    return { passed };
  } finally {
    useGuildStore.setState(previousState);
  }
}
