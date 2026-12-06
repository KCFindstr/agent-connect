/**
 * English copy for the Project Showcase & Management modal, Project Carpet founding, and the Build
 * Mode axial facing badge.
 */
export const enShowcase = {
  "showcase.projectSettings.changed": "Project settings changed. Agents run with these settings off.",
  "showcase.projectSettings.unreadable": "Project settings could not be read. Agents run with these settings off.",
  "showcase.projectSettings.accept": "Use new settings",
  "showcase.projectSettings.stale": "The project settings files changed again.",
  // ── Project Showcase ─────────────────────────────────────────
  "showcase.subtitle": "Every guild project and its crew",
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
  "showcase.hero.approvals": "{count} waiting on you",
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
  "showcase.usage.title": "Usage",
  "showcase.usage.more": "All statistics",
  "showcase.worktrees.title": "Separate worktrees",
  "showcase.worktrees.description": "Copies of the repository made so agents can write at the same time without touching each other's files.",
  "showcase.worktrees.off": "No worktrees",
  "showcase.worktrees.off.on": "Agents work in your folder and take turns. An agent that already has a worktree keeps it until you remove it.",
  "showcase.worktrees.off.off": "The first agent works in your folder. Each other agent gets its own worktree, so they can write at the same time.",
  "showcase.worktrees.owner": "Made for {name}",
  "showcase.worktrees.ownerGone": "an agent that was retired",
  "showcase.worktrees.inUse": "In use",
  "showcase.worktrees.missing": "Folder is gone",
  "showcase.worktrees.dirty": "Uncommitted changes",
  "showcase.worktrees.commits": "Commits only here: {count}",
  "showcase.worktrees.remove": "Remove",
  "showcase.worktrees.removeRisky": "Remove anyway",
  "showcase.worktrees.ask": "Remove this folder? Its branch stays in the repository.",
  "showcase.worktrees.askRisky": "This folder holds work that may exist nowhere else. Removing it deletes uncommitted changes for good. Commits stay on the branch.",
  "showcase.worktrees.removed": "Worktree {branch} removed",
  "showcase.worktrees.removedKeptBranch": "Worktree removed, branch {branch} kept",
  "showcase.budgets.unknown": "Unknown",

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
  "cmdk.action.showcase": "Manage projects & seated agents",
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
  "workspace.path.browse": "Choose a folder",
  "projectSetup.trustNow": "Review and trust this folder next",
  "showcase.permissions.title": "Agent permissions",
  "showcase.permissions.description": "Every agent in this project runs in this mode, and new agents start in it.",
  "showcase.permissions.full_control": "No sandbox. Never waits for permission; questions still reach you.",
  "showcase.permissions.others": "{count} agents here use another mode.",
  "showcase.permissions.others.one": "{count} agent here uses another mode.",
  "showcase.permissions.applyAll": "Apply to all",
  "showcase.permissions.confirm":
    "Every agent in {name} will run any command without your permission and without a sandbox, including deletes and network calls. Questions still reach you. Only for folders you trust.",
} as const;
