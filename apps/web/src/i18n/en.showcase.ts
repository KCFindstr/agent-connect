/**
 * English copy for the Project Showcase & Management modal, Project Carpet founding, and the Build
 * Mode axial facing badge.
 */
export const enShowcase = {
  // ── Project Showcase ─────────────────────────────────────────
  "showcase.subtitle": "Every guild project, its crew, and its budgets",
  "showcase.operation": "Project editing",
  "showcase.selector": "Guild projects",
  "showcase.archived": "Archived",
  "showcase.newProject": "New Project",
  "showcase.newProject.hint": "Lay a Project Carpet in Build Mode to found a new pod",
  "showcase.newProject.unavailable": "Founding a project needs Build Mode on the desktop campus",
  "showcase.empty.title": "No projects yet",
  "showcase.empty.body": "Lay a Project Carpet in Build Mode to found your first guild project.",
  "showcase.archivedNote": "This project is resting in Project Storage. Lay a Project Carpet or desk to bring it back.",
  "showcase.openStorage": "Open Project Storage",
  "showcase.unavailable": "Editing projects isn't available over this connection yet.",

  // ── Live workspace telemetry ─────────────────────────────────
  "showcase.hero.telemetry": "Live workspace",
  "showcase.hero.branch": "Git branch: {branch}",
  "showcase.hero.noBranch": "No branch detected",
  "showcase.hero.worktrees": "{count} active worktrees",
  "showcase.hero.worktreesUnknown": "Worktrees on desktop",
  "showcase.hero.quests": "{count} open quests",
  "showcase.hero.approvals": "{count} pending approvals",
  "showcase.hero.carpet": "Carpet {w} × {h}",
  "showcase.hero.summaryNote": "Remote summary: branch and worktree details appear on the desktop app.",

  // ── Identity & repository ────────────────────────────────────
  "showcase.identity.title": "Identity & repository",
  "showcase.identity.description": "Rename the project, choose its accent and glyph, and bind its repository folder.",
  "showcase.identity.repoDesktopOnly": "Desktop only",
  "showcase.identity.repoHidden": "Hidden on remote devices",
  "showcase.identity.repoRemoteNote": "The repository folder lives on the host computer, so it can only be changed from the desktop app.",
  "showcase.identity.reset": "Reset",
  "showcase.identity.saved": "{name} updated",
  "showcase.identity.nameInvalid": "Project name must be a single line without control characters.",

  // ── Workspace budgets ────────────────────────────────────────
  "showcase.budgets.title": "Workspace budgets",
  "showcase.budgets.description": "Live usage against this project's caps. Leave a cap blank for no limit.",
  "showcase.budgets.turns": "Hourly turns",
  "showcase.budgets.tokens": "Hourly tokens",
  "showcase.budgets.spend": "Daily spend",
  "showcase.budgets.cap": "{metric} cap",
  "showcase.budgets.ofCap": "{value} / {cap}",
  "showcase.budgets.invalid": "Use a positive number, or leave it blank for no cap.",
  "showcase.budgets.unknown": "Unknown",
  "showcase.budgets.clear": "Clear cap",
  "showcase.budgets.clearing": "Will clear cap",
  "showcase.budgets.save": "Save caps",
  "showcase.budgets.saved": "Budget caps saved",

  // ── Seated agents ────────────────────────────────────────────
  "showcase.roster.title": "Seated agents",
  "showcase.roster.empty": "No companions are seated on this project yet.",
  "showcase.roster.open": "Open {name} in the Inspector",

  // ── Quick actions & Pod Integrator ───────────────────────────
  "showcase.actions.title": "Quick actions",
  "showcase.actions.projectTalkHint": "Brief the Chief of Staff",
  "showcase.queue.count": "{count} waiting to merge",
  "showcase.queue.conflicts": "{count} conflicts",
  "showcase.queue.conflictOne": "1 conflict",
  "showcase.queue.jump": "Open in Project Talk",
  "showcase.queue.show": "Show merge queue",
  "showcase.queue.hide": "Hide merge queue",

  // ── Command palette & Project Carpet ─────────────────────────
  "cmdk.action.showcase": "Manage projects, budgets & seated agents",
  "projectSetup.carpetLabel": "{name} · Project Carpet",

  // ── Build Mode axial facing (0=SE, 1=SW, 2=NW, 3=NE) ─────────
  "build.rotate.aria": "Rotate (R), facing {facing}",
  "build.facing.0": "SE",
  "build.facing.1": "SW",
  "build.facing.2": "NW",
  "build.facing.3": "NE",
  "build.facingName.0": "south-east",
  "build.facingName.1": "south-west",
  "build.facingName.2": "north-west",
  "build.facingName.3": "north-east",

  // ── Workspace trust & local path autocomplete ────────────────
  "workspace.trust.button": "Trust workspace",
  "workspace.trust.revoke": "Revoke trust",
  "workspace.trust.trustedToast": "Workspace trusted",
  "workspace.trust.untrustedToast": "Workspace trust revoked",
  "workspace.trust.needsRepo": "Add a repository folder first",
  "workspace.trust.unavailable": "Workspace trust can only be changed on the desktop app.",
  "workspace.path.suggestions": "Local folder suggestions",
  "projectSetup.trustNow": "Trust this workspace",
} as const;
