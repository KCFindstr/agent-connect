# Guild coin economy

Status: First release in progress (v0.2.0). Replaces the old reward, model career and coin unlock system.

## Goal

Agents earn coins by working. The Coin Mint mints them, and both the Guild Master and the agents spend them. Coins are cosmetic only.

The shared numbers live in [`packages/shared-types/src/coinEconomy.json`](../../packages/shared-types/src/coinEconomy.json). TypeScript imports the file, and Rust reads it with `include_str!`, so the prices are never written twice. The wire types are in [`packages/shared-types/src/coins.ts`](../../packages/shared-types/src/coins.ts).

## Behaviour

### Coin Mint

- There is one Mint per guildhouse (`asset_id = "coin_mint"`, kind `decor`, 2x1 footprint). It is part of the default room, near the back wall. Existing guildhouses get it on the nearest free spot. It can be moved and rotated but never deleted. Layouts, presets and imports keep it, and the daemon puts it back if it goes missing.
- **Nobody working:** the window is dim and nothing moves.
- **Working:** the window glows and coins tumble inside and drop into the tray. They fall faster with more agents.
- **Coins waiting:** the tray fills in 3 stages: a few (under 300), a heap (300 to 3,599), then a sparkling heap.
- **Bubble:** from 300 waiting coins, a gold coin bubble with the amount pulses above the Mint. It has the same size, pulse and hover growth as the approval bubble, in gold. A red approval bubble always draws in front of it. Anything with a bubble is clickable.
- **Hover:** shows the coins waiting and how many agents are minting now.
- **Collect:** clicking the bubble or the Mint flies the coins to the total. A short note then shows who earned what and fades.
- **No cap and nothing lost:** coins wait until collected. A purchase auto-collects first when the tray holds the shortfall.
- **Levels:** second release. The level is always 1 for now.

### Minting

- **Rate:** 1 coin per second of agent work. Every running subagent also earns 1/s, so an agent with 3 running subagents earns 4/s.
- **Counts:** any running turn, including user prompts, agent messages and scheduled check-ins. Work-Focused and Silent agents count the same as Living ones. Turns that end in an error or are stopped count too.
- **Doesn't count:**
  - waiting for an approval or an answer;
  - queued prompts;
  - paused, sleeping or idle agents and subagents;
  - time while the PC sleeps (a tick gap over 5 s credits only 1 s);
  - anything after 10 minutes without output.
- **Daemon side:** the daemon counts, so coins build up with no window open. Counts stay in memory and are saved at turn end and at most once a minute.

### Furniture

- **Prices:** every copy of a priced piece has a price (17 furniture pieces plus `tile_accent` at 20, `wall_brick` at 100 and `wall_garden` at 150, see `furniturePrices` in the JSON) and is owned once bought. Desks, whiteboards, quest bells, project carpets, plants, default floors (`tile_wood`, `tile_stone`), default walls (`wall_window`, `wall_wood`) and room size are always free.
- **Default room:** the Mint, 3 desks, the whiteboard, the quest bell, one carpet and a plant. The welcome gift of 3,600 covers a first café table (1,800) with 1,800 to spare.
- **Buying:** pick and place. Coins leave when the piece lands.
- **Spares:** a removed piece (or painted-over priced tile/wall) stays owned. Its tile shows "1 spare" instead of a price, and placing a spare is free.
- **Undo:** undoing a purchase refunds it in full.
- **Presets and imports:** these use owned copies and spares first, then show one total.
- **Creative Mode:** places everything for free. Creative furniture copies carry `metadata.creative = true`, show a "Creative" label and never become spares; Creative-painted surfaces never trigger retroactive charges when Creative Mode is turned off.
- **Placed before this release:** furniture placed before migration `0006` stays free, and existing priced floor/wall tiles never trigger retroactive charges because only net additions are billed.

### Treats

Treats move coins from the total to the agent's purse. The treat is the tier, and one click sends it.

| Treat | Coins | When |
| --- | ---: | --- |
| Headpat | 0 | any time: hearts and a happy face |
| Honey Scone | 300 | good work: a snack break at the desk |
| Mana Parfait | 1,200 | great work: sparkles, and nearby agents look over |
| MVP Trophy | 3,600 | outstanding work: the room cheers, and it counts on the Careers page |

- **Confirmation:** shows a short Undo, valid for 60 s and only while the purse still holds the coins.
- **Where:** an optional note sits above the treats. Treats are also in the agent's quick actions.
- **Short of coins:** the tile shows how many coins are missing. Headpats always work.
- **Careers page:** counts treats per agent. Treats and notes survive a restart.

### Agents

- **Purse sources:**
  - treats;
  - pocket money: 200 coins for the first turn the agent finishes in each 5 hours, counted from the last payout (+30 per Mint level above 1).

  Agents are never told how the Mint pays. Subagents mint but have no purse.
- **Outings:** the daemon picks them, with no model call and no turn.
  - Coffee or snack at a café table, coffee bar or snack bar: 50.
  - One 45 s arcade match: 50.
- **When outings happen:** right after a turn longer than 10 minutes, otherwise at most once every 30 minutes while idle. Only for Living agents, and only while a guildhouse window is open (a campus presence lease of 75 s, renewed every 30 s by visible clients).
- **Work first:** a turn starting during an outing cancels it. An arcade match is refunded. Coffee and snacks are not.
- **Gifts:** the agent decides, with the `world_give_gift` tool (`to_seat_id`, `gift`, optional `note`). Nothing is given at random.
  - Headpat (free), Coffee (50) and Snack (60). A drink or snack is spent at the café.
  - Honey Scone (300), Mana Parfait (1,200) and MVP Trophy (3,600), at the prices the user pays. The coins move from the giver's purse to the teammate's purse. They do not count on the Careers page, which counts the user's treats.
  - Living agents only, to a teammate in the same project. The rate is one gift a minute, with a burst of 2, and there is no total.
  - The payment and the notice (`peer_gift_received` with `giftKind`, `coins` and `note`) commit in one transaction. The giver's walk to the desk is an outing for show: it needs an open guildhouse window, and a new turn cancels it without touching the gift.
- **Retired or deleted agents:** a retired agent keeps its purse. A deleted agent's purse returns to the total.

### Arcade

- **Timeline:** 0-3 s Ready. 3-28 s streaks: each hit scores 100 x the streak multiplier (up to x8), and a 5 s power-up doubles it. A close call loses 1 of 3 hearts and resets the streak. 28-40 s finale. 40-45 s result. A clear adds 2,000 plus 500 per heart left.
- **Early end:** losing all 3 hearts ends the match at once (result shown for 5 s) instead of playing on to 45 s.
- **Shared numbers:** beat and power-up times are rounded to 0.01 s before scoring, so the daemon and every window compute the same score; the script's `score` is authoritative.
- **Play style:** fixed per agent from a hash of the seat id. Careful (risk 0.035, step 5) clears about 80%, steady (0.052, 4) 59% and daring (0.068, 3) 42%.
- **Games:** Modern "Star Rescue", Cyberpunk "Neon Drift", Fantasy "Harp Solo". All themes draw the same match.
- **Watching:**
  - A record bar fills toward the machine's best. A new best gets confetti and one Activity line (`arcade_record`).
  - Up to 2 idle Living agents watch for free.
  - Clicking the screen opens a larger view. An idle machine shows its 5 best scores. The arcade's lighting shortcut moves to the lantern.
- **Budget:**
  - 96x72 px at 12 fps (8 on GPU Saver).
  - At most 2 moving screens. Others show a still and the score.
  - Nothing is drawn when hidden, covered or off screen. Below 65% zoom only a score label shows. Reduce Motion shows a still and the final score.
  - The code is loaded on first use. If the room falls behind its frame rate, the arcade stills first.

## Implementation contract

### Database: migration step 6 `0006_coin_economy` (breaking, `min_app_version = "0.1.3"`)

The app version moves to 0.2.0 everywhere. The automatic `VACUUM INTO` backup in `apply_pending_migrations` runs before the step.

**Drops:**
- `model_career_view`, `trg_reward_events_no_update`, `idx_reward_events_family_created` and `reward_events`;
- activity rows of kind `reward_granted`.

**Creates:**

```sql
CREATE TABLE coin_accounts (
  account_id TEXT PRIMARY KEY,               -- 'guild' or 'seat:<seat_id>'
  balance INTEGER NOT NULL CHECK (balance >= 0),
  last_pocket_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE TABLE coin_entries (                  -- one record per change, append-only
  entry_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  delta INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('welcome_gift','mint_collect','furniture_purchase',
    'furniture_refund','treat','treat_undo','pocket_money','outing','outing_refund','purse_returned')),
  ref_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_coin_entries_account_created ON coin_entries(account_id, created_at);
CREATE TABLE coin_mint_tray (
  seat_id TEXT PRIMARY KEY,
  pending INTEGER NOT NULL CHECK (pending >= 0),
  minted_total INTEGER NOT NULL CHECK (minted_total >= 0),
  updated_at TEXT NOT NULL
);
CREATE TABLE furniture_ownership (
  asset_id TEXT PRIMARY KEY,
  owned INTEGER NOT NULL CHECK (owned >= 0),
  updated_at TEXT NOT NULL
);
CREATE TABLE treats (
  treat_id TEXT PRIMARY KEY,
  seat_id TEXT NOT NULL,
  treat TEXT NOT NULL CHECK (treat IN ('headpat','honey_scone','mana_parfait','mvp_trophy')),
  coins INTEGER NOT NULL CHECK (coins >= 0),
  note TEXT,
  created_at TEXT NOT NULL,
  undone_at TEXT
);
CREATE INDEX idx_treats_seat_created ON treats(seat_id, created_at);
CREATE TABLE arcade_scores (
  score_id TEXT PRIMARY KEY,
  object_id TEXT NOT NULL,
  seat_id TEXT NOT NULL,
  score INTEGER NOT NULL CHECK (score >= 0),
  style TEXT NOT NULL CHECK (style IN ('careful','steady','daring')),
  cleared INTEGER NOT NULL CHECK (cleared IN (0,1)),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_arcade_scores_object_score ON arcade_scores(object_id, score DESC);
```

**Seeds:**
- the `guild` account with 3,600 and its `welcome_gift` entry;
- `furniture_ownership.owned` = the count of placed copies per priced asset, so existing furniture stays free.

**Retention:** `coin_entries` joins the retention list. Balances live in `coin_accounts`, so pruning old entries never changes a balance. `arcade_scores` keeps each machine's top 5 and each seat's best, and the rest are pruned on insert.

### Rust

- `acr_core::coins`:
  - economy constants parsed once from the JSON;
  - serde types mirroring `coins.ts` (`rename_all = "camelCase"`; `TreatKind`, `ArcadePlayStyle`, `OutingKind` and `OutingPhase` in snake_case);
  - the arcade match generator, a port of the prototype `makeMatch` with the same `hash`;
  - `play_style_for_seat`.
- `acr_core::sqlite::coins`: store methods.
- `RejectionCode::InsufficientCoins` serializes as `INSUFFICIENT_COINS`.
- **Build edits** (`sqlite/world.rs`), inside the existing edit transaction:
  - PlaceObject of a priced asset: if Creative Mode is on, set `metadata.creative = true` and charge nothing. Otherwise use a spare if one exists (`owned - placed non-creative copies`). Otherwise charge the price and add one to `owned`. If the total is short, auto-collect the tray first when that covers it, or reject with `INSUFFICIENT_COINS`.
  - A batch is charged as one total, all or nothing.
  - The undo payload stores the purchases (serde default empty), and the inverse refunds them and lowers `owned`.
  - `BuildUndoEntry.coinsSpent` reports the charge.
  - Removing a copy leaves it owned, so it becomes a spare automatically.
  - RemoveObject of the Mint is rejected (`INVALID_INPUT`). Layout diff, presets and imports never remove it.
  - `ensure_coin_mint` runs at startup and after build edits, and places the Mint near the back wall if it is missing.
- **Starter seed** (`settings.rs`): drop the café, lantern, browser bay, drawing corner and research nook. Add the Mint.
- **Daemon `CoinEngine`** (`crates/acr-daemon/src/coins.rs`):
  - a 1 s ticker accrues per seat into in-memory counters and flushes to `coin_mint_tray`;
  - pays pocket money from `on_seat_turn_finished`;
  - gives and undoes treats;
  - collects the tray;
  - runs the outing scheduler and the arcade matches;
  - tracks the presence lease;
  - returns a deleted seat's purse.
- **Events** (`events.rs`): `CoinsUpdated { daemon_epoch, state }`, `AgentOuting { daemon_epoch, outing }` and `TreatGiven { daemon_epoch, treat }`. `CoinsUpdated` fires when the minting rate changes, and on each flush, collect, purchase, treat, pocket payout and outing. Bursts are coalesced to at most one per second. Every `CoinState` carries a `revision` that rises on each change, and clients ignore an older revision from the same daemon epoch. Devices limited to a project or seat get `CoinsInvalidated { daemon_epoch, revision }` instead and refetch their filtered snapshot; their outing events name only agents they may see.
- **Removed:**
  - `award_reward*`;
  - `model_careers` in `FourLedgersSnapshot`;
  - the careers part of `stats.summary`;
  - the MCP tools `world_get_my_stats` and `world_get_leaderboard`;
  - `ActivityKind::RewardGranted`, which becomes `TreatGiven` and `ArcadeRecord`;
  - `SnackType`, `RewardEvent` and `ModelCareerView`;
  - the reward Companion routes, the Tauri command, `build.rs` entries and capabilities.
- **IPC, Tauri and Companion:**
  - `get_coin_state`, `collect_mint`, `give_treat`, `undo_treat`, `list_treats`, `set_campus_presence` and `import_campus_layout` (a whole layout in one transaction, charged all or nothing);
  - the routes listed in `ipc.ts`.
  - Reads need `companion:read`. Spending (collect, treats, purchases, imports) needs `companion:write` and a device with no `project:` or `seat:` resource scopes, rechecked inside the write transaction. Collect and treat undo return a full snapshot, so they also need `companion:read`. Presence needs `companion:read`.

### Web

- **Store:** `stores/coinStore.ts` holds the seam. Its selectors are `useCoinBalance`, `useMintState`, `useOutings`, `useArcadeBoard` and `usePurseCoins`. Its helpers are `mintPendingAt`, `mintTrayStage`, `mintShowsBubble` and `placementCost`. Its actions are `collect`, `giveTreat`, `undoTreat` and `refresh`.
- **Client:** `DaemonClient` gains `getCoinState`, `collectMint`, `giveTreat`, `undoTreat`, `listTreats` and `setCampusPresence`.
- **Events:** the event router feeds `coins_updated` to `applyState`, `agent_outing` to `applyOuting`, and `treat_given` to `noteTreat`.
- **Campus:** the Mint sprite, tray, bubble, hover tip and collect animation; the arcade (`campus/arcade/`: a match replay port of the prototype, three game scenes and a canvas overlay); outing choreography and the arcade view modal.
- **Features:** the Treat tab (replacing RewardTab), the Careers page by agent, the HUD total, the purse on the Profile page, Build Mode prices, spares and the Creative label, and preset totals.
