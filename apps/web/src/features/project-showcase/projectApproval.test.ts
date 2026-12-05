import { translate } from "../../i18n/translate";
import { projectModeOf, seatModeFor } from "./useProjectApproval";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`projectApproval: ${message}`);
}

export function runProjectApprovalTests(): { passed: number } {
  let passed = 0;

  assert(projectModeOf({ defaultApprovalMode: "full_control" }, "manual") === "full_control", "the project's saved mode");
  assert(projectModeOf({ defaultApprovalMode: null }, "auto_workspace") === "auto_workspace", "none saved: Settings' default for new agents");
  passed += 1;

  assert(seatModeFor("smart", { available: false, reason: "model" }) === "auto_workspace", "no Smart in this CLI: Auto Workspace");
  assert(seatModeFor("smart", null) === "auto_workspace", "Smart unknown: Auto Workspace");
  assert(seatModeFor("smart", { available: true, reason: null }) === "smart", "Smart where the CLI has it");
  assert(seatModeFor("full_control", null) === "full_control", "other modes pass through");
  passed += 1;

  assert(translate("en", "showcase.permissions.others.one", { count: 1 }) === "1 agent here uses another mode.", "one agent");
  assert(translate("zh-CN", "showcase.permissions.others", { count: 2 }) === "此处有 2 个代理使用其他模式。", "zh-CN count");
  assert(translate("en", "approvalMode.nextTurn.many", { count: 3 }) === "3 agents switch mode from the next turn", "several deferred switches");
  assert(translate("zh-CN", "approvalMode.nextTurn.many", { count: 3 }) === "3 个代理将从下一回合起切换模式", "zh-CN deferred switches");
  assert(translate("zh-CN", "showcase.permissions.description") === "此项目中的所有代理都以此模式运行，新代理也从此模式开始。", "zh-CN description");
  passed += 1;

  return { passed };
}
