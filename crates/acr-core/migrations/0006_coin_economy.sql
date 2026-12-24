-- Guild coin economy (docs/design/guild-coin-economy.md). Replaces rewards and model careers.

DROP VIEW IF EXISTS model_career_view;
DROP TRIGGER IF EXISTS trg_reward_events_no_update;
DROP INDEX IF EXISTS idx_reward_events_family_created;
DROP TABLE IF EXISTS reward_events;
DELETE FROM activity_log WHERE kind = 'reward_granted';

CREATE TABLE coin_accounts (
    account_id TEXT PRIMARY KEY,
    balance INTEGER NOT NULL CHECK (balance >= 0),
    last_pocket_at TEXT,
    updated_at TEXT NOT NULL
);

CREATE TABLE coin_entries (
    entry_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    delta INTEGER NOT NULL,
    reason TEXT NOT NULL CHECK (reason IN ('welcome_gift', 'mint_collect', 'furniture_purchase',
        'furniture_refund', 'treat', 'treat_undo', 'pocket_money', 'outing', 'outing_refund', 'purse_returned')),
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
    treat TEXT NOT NULL CHECK (treat IN ('headpat', 'honey_scone', 'mana_parfait', 'mvp_trophy')),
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
    style TEXT NOT NULL CHECK (style IN ('careful', 'steady', 'daring')),
    cleared INTEGER NOT NULL CHECK (cleared IN (0, 1)),
    created_at TEXT NOT NULL
);
CREATE INDEX idx_arcade_scores_object_score ON arcade_scores(object_id, score DESC);

-- A deleted agent's purse returns to the total, whichever path deletes the seat.
CREATE TRIGGER trg_seat_instances_return_purse
AFTER DELETE ON seat_instances
WHEN EXISTS (SELECT 1 FROM coin_accounts WHERE account_id = 'seat:' || OLD.seat_id)
BEGIN
    INSERT INTO coin_entries (entry_id, account_id, delta, reason, ref_id, created_at)
    SELECT 'purse-' || lower(hex(randomblob(16))), 'guild', balance, 'purse_returned', OLD.seat_id,
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM coin_accounts WHERE account_id = 'seat:' || OLD.seat_id AND balance > 0;
    INSERT INTO coin_entries (entry_id, account_id, delta, reason, ref_id, created_at)
    SELECT 'purse-' || lower(hex(randomblob(16))), account_id, -balance, 'purse_returned', OLD.seat_id,
           strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM coin_accounts WHERE account_id = 'seat:' || OLD.seat_id AND balance > 0;
    UPDATE coin_accounts
    SET balance = balance + (SELECT balance FROM coin_accounts WHERE account_id = 'seat:' || OLD.seat_id),
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    WHERE account_id = 'guild';
    DELETE FROM coin_accounts WHERE account_id = 'seat:' || OLD.seat_id;
END;

INSERT INTO coin_accounts (account_id, balance, last_pocket_at, updated_at)
VALUES ('guild', 3600, NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
INSERT INTO coin_entries (entry_id, account_id, delta, reason, ref_id, created_at)
VALUES ('welcome-gift', 'guild', 3600, 'welcome_gift', NULL, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

-- Furniture placed before this release stays free: every placed copy counts as owned.
INSERT INTO furniture_ownership (asset_id, owned, updated_at)
SELECT asset_id, COUNT(*), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM town_objects
WHERE asset_id IN ('prop_lantern', 'prop_divider', 'prop_cafe', 'prop_cat_tree', 'prop_sofa',
    'prop_bulletin_kiosk', 'prop_snack_bar', 'browser_bay', 'research_nook', 'prop_vinyl_deck',
    'prop_trophy_case', 'drawing_corner', 'prop_coffee_bar', 'prop_server_rack', 'prop_aquarium',
    'prop_arcade', 'prop_portal_arch')
GROUP BY asset_id;
