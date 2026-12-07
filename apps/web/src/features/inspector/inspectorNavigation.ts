import { Award, GitCompareArrows, MessageSquare, User, Users, type LucideIcon } from "lucide-react";

import type { TranslationKey } from "../../i18n";
import type { InspectorTab } from "../../stores";

export const INSPECTOR_NAVIGATION: Readonly<Record<InspectorTab, { label: TranslationKey; icon: LucideIcon }>> = {
  chat: { label: "inspector.tab.chat", icon: MessageSquare },
  profile: { label: "inspector.tab.profile", icon: User },
  subagents: { label: "inspector.tab.subagents", icon: Users },
  artifacts: { label: "workbench.rail.changes", icon: GitCompareArrows },
  reward: { label: "inspector.tab.reward", icon: Award },
};
