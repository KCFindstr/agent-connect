/** Project actions and search snippets: editing rules and how matches are cut. */
import type { ActionTarget, ProjectAction, SeatInstance } from "@acr/shared-types";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { snippetParts } from "../search/snippet";
import { canEditProjectActions, emptyAction, emptyStep, inputReference, isComplete, keyError, movedIds, movedSteps, targetChoices, targetOf, targetValue } from "./actionModel";
import { translate } from "../../i18n";
import { ActionRow } from "./ActionRow";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`actionModel: ${message}`);
}

export function runActionModelTests(): { passed: number } {
  let passed = 0;

  {
    const quest = emptyAction();
    assert(!isComplete(quest), "an empty quest cannot be saved");
    assert(!isComplete({ ...quest, name: "Review" }), "every prompt needs text");
    assert(isComplete({ ...quest, name: "Review", steps: [{ ...emptyStep(), text: "Look at it" }] }), "one prompt is enough");
    assert(!isComplete({ ...quest, name: "Review", steps: [] }), "a quest has at least one prompt");
    passed += 1;
  }

  {
    const inputs = [
      { key: "port", label: "", defaultValue: "" },
      { key: "PORT", label: "", defaultValue: "" },
      { key: "1st", label: "", defaultValue: "" },
    ];
    assert(inputs[0] !== undefined && keyError(inputs[0], inputs) === "twice", "keys are compared without case");
    assert(inputs[2] !== undefined && keyError(inputs[2], inputs) === "invalid", "a key starts with a letter");
    assert(inputReference("port") === "{{port}}", "prompts use braces");
    passed += 1;
  }

  {
    const step = (text: string, waitForPrevious: boolean) => ({ ...emptyStep(), text, waitForPrevious });
    const steps = [step("a", false), step("b", true), step("c", true)];
    const up = movedSteps(steps, 1, -1);
    assert(up.map(({ text }) => text).join() === "b,a,c" && up[0]?.waitForPrevious === false && up[1]?.waitForPrevious === false, "a step moved to the top stops waiting");
    assert(movedSteps(steps, 2, -1).map(({ text, waitForPrevious }) => `${text}${waitForPrevious ? "+" : ""}`).join() === "a,c+,b+", "other steps keep their wait");
    assert(movedSteps(steps, 0, -1).map(({ text }) => text).join() === "a,b,c" && movedSteps(steps, 2, 1).length === 3, "not past the ends");
    passed += 1;
  }

  {
    const targets: ActionTarget[] = [{ kind: "lead" }, { kind: "project_talk" }, { kind: "family", family: "gpt" }, { kind: "seat", seatId: "seat:odd" }];
    for (const target of targets) assert(JSON.stringify(targetOf(targetValue(target))) === JSON.stringify(target), `${target.kind} survives the dropdown`);
    const seat = (seatId: string, projectId: string, seatRole: string, lifecycleState: string): SeatInstance => ({ seatId, projectId, seatRole, lifecycleState, canonicalModelFamily: "gpt" }) as SeatInstance;
    const choices = targetChoices([seat("a", "p", "lead", "awake"), seat("b", "p", "worker", "awake"), seat("c", "p", "lead", "retired"), seat("d", "q", "lead", "awake")], "p");
    assert(choices.seats.map(({ seatId }) => seatId).join() === "a,b" && choices.families.join() === "gpt", "only this project's living agents are offered");
    passed += 1;
  }

  {
    assert(movedIds(["a", "b", "c"], "b", -1)?.join() === "b,a,c" && movedIds(["a", "b", "c"], "b", 1)?.join() === "a,c,b", "one place up or down");
    assert(movedIds(["a", "b"], "a", -1) === null && movedIds(["a", "b"], "x", 1) === null, "not past the ends");
    passed += 1;
  }

  {
    const parts = snippetParts("fix the session store", [[8, 15]]);
    assert(parts.map(({ text }) => text).join("|") === "fix the |session| store" && parts[1]?.hit === true, "the match is its own part");
    assert(snippetParts("abc", [[0, 2], [1, 3], [2, 9]]).map(({ text }) => text).join("") === "abc", "overlapping or too long ranges lose no text");
    assert(snippetParts("", []).length === 0, "nothing for an empty snippet");
    passed += 1;
  }

  const action: ProjectAction = { ...emptyAction(), id: "quest", name: "Review", projectId: "pod", state: "ok", brokenReason: null,
    revision: 1, position: 1, lastRun: null, createdAt: "2026-12-04T00:00:00Z", updatedAt: "2026-12-04T00:00:00Z" };
  const row = (grant: boolean, displayed = action) => renderToStaticMarkup(createElement(ActionRow, { action: displayed, editable: canEditProjectActions(grant, { orphanedAt: null }),
    busy: false, first: false, last: false, onRun: () => undefined, onStop: () => undefined, onEdit: () => undefined, onDelete: () => undefined, onMove: () => undefined }));
  for (const control of ['aria-label="Edit"', 'aria-label="Delete"', 'aria-label="Move up"', 'aria-label="Move down"']) {
    assert(row(true).includes(control) && !row(false).includes(control), "editing controls follow the transport flag: " + control);
  }
  const running: ProjectAction = { ...action, lastRun: { runId: "run", actionId: action.id, projectId: action.projectId, state: "running", stepsSent: 0,
    startedAt: action.createdAt, endedAt: null, operationIds: [] } };
  assert(row(false).includes(translate("en", "actions.run")) && row(false, running).includes(translate("en", "actions.stop")), "sending and stopping stay available");
  assert(!canEditProjectActions(true, { orphanedAt: action.createdAt }), "orphaned projects stay read-only");
  passed += 1;

  return { passed };
}
