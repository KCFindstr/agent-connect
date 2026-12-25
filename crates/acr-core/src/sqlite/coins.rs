//! Guild coin economy storage: balances, the Mint tray, furniture ownership, treats, purses and
//! arcade scores. Every balance change writes a `coin_entries` row in the same transaction.

use std::collections::{BTreeMap, HashMap, HashSet};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::{Row, SqliteConnection};
use uuid::Uuid;

use crate::coins::{
    economy, furniture_price, pocket_money_coins, seat_account, AgentCareer, AgentPurse,
    ArcadeBoard, ArcadePlayStyle, ArcadeScore, FurnitureOwnership, GiftKind, GiveTreatRequest,
    MintShare, TreatKind, TreatRecord, COIN_MINT_ASSET_ID, COIN_MINT_OBJECT_ID, GUILD_ACCOUNT,
};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ObjectId, SeatId};
use crate::mailbox::{MailboxKind, NewNotice, NoticeDelivery, NoticeRetraction};
use crate::policy::{Principal, COMPANION_READ_SCOPE, COMPANION_WRITE_SCOPE};
use crate::redaction::strip_bidi_overrides;

use super::devices::verify_coin_spender_tx;
use super::history::storage;
use super::{parse_rfc3339, SqliteStore};

pub const MAX_TREAT_NOTE_CHARS: usize = 280;
pub const MAX_TREAT_LIST: u32 = 200;
const HEADPAT_COOLDOWN_MS: i64 = 3_000;
/// Scopes a spending device needs; mutations that answer with the coin state also need reading.
pub(super) const SPEND: &[&str] = &[COMPANION_WRITE_SCOPE];
const SPEND_AND_READ: &[&str] = &[COMPANION_WRITE_SCOPE, COMPANION_READ_SCOPE];

/// Persisted coin state; the daemon adds live minting on top.
#[derive(Debug, Clone, Default)]
pub struct CoinLedgers {
    pub balance: i64,
    /// `(seat, pending, minted_total)` for every tray row.
    pub tray: Vec<(SeatId, i64, i64)>,
    pub mint_object_id: Option<ObjectId>,
    pub furniture: Vec<FurnitureOwnership>,
    pub purses: Vec<AgentPurse>,
    pub careers: Vec<AgentCareer>,
    pub arcade_boards: Vec<ArcadeBoard>,
}

/// A gift one agent gave another, as written.
#[derive(Debug, Clone, PartialEq)]
pub struct PeerGift {
    pub gift_id: String,
    /// What the giver's purse holds now.
    pub coins_left: i64,
    pub notice: NoticeDelivery,
}

/// Copies of one priced piece bought by a build edit, kept in its undo payload for the refund.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct FurniturePurchase {
    pub asset_id: String,
    pub copies: i64,
    pub coins: i64,
}

pub(super) fn stamp(now: DateTime<Utc>) -> String {
    now.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn insufficient_coins(short: i64) -> CoreError {
    CoreError::rejected(
        RejectionCode::InsufficientCoins,
        format!("not enough coins: {short} more needed"),
    )
}

/// The trimmed note of a treat or gift, `None` when it is empty.
fn clean_note(note: Option<&str>) -> CoreResult<Option<String>> {
    let note = note
        .map(|note| strip_bidi_overrides(note).trim().to_owned())
        .filter(|note| !note.is_empty());
    if note.as_ref().is_some_and(|note| {
        note.chars().count() > MAX_TREAT_NOTE_CHARS
            || note.chars().any(|c| c.is_control() && c != '\n')
    }) {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            format!("notes hold up to {MAX_TREAT_NOTE_CHARS} characters"),
        ));
    }
    Ok(note)
}

async fn balance_tx(conn: &mut SqliteConnection, account_id: &str) -> CoreResult<i64> {
    let balance: Option<i64> =
        sqlx::query_scalar("SELECT balance FROM coin_accounts WHERE account_id = ?")
            .bind(account_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(storage)?;
    Ok(balance.unwrap_or(0))
}

/// Adds `delta` (negative to spend) to an account and records the entry.
async fn change_balance_tx(
    conn: &mut SqliteConnection,
    account_id: &str,
    delta: i64,
    reason: &str,
    ref_id: Option<&str>,
    now: DateTime<Utc>,
) -> CoreResult<()> {
    let next = balance_tx(conn, account_id).await? + delta;
    if next < 0 {
        return Err(insufficient_coins(-next));
    }
    let at = stamp(now);
    sqlx::query(
        "INSERT INTO coin_accounts (account_id, balance, last_pocket_at, updated_at) VALUES (?, ?, NULL, ?)
         ON CONFLICT(account_id) DO UPDATE SET balance = excluded.balance, updated_at = excluded.updated_at",
    )
    .bind(account_id)
    .bind(next)
    .bind(&at)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    sqlx::query(
        "INSERT INTO coin_entries (entry_id, account_id, delta, reason, ref_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(account_id)
    .bind(delta)
    .bind(reason)
    .bind(ref_id)
    .bind(&at)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    Ok(())
}

/// Moves every waiting coin into the total as one `mint_collect` entry.
async fn collect_tray_tx(
    conn: &mut SqliteConnection,
    now: DateTime<Utc>,
) -> CoreResult<(i64, Vec<MintShare>)> {
    let shares: Vec<MintShare> = sqlx::query(
        "SELECT seat_id, pending FROM coin_mint_tray WHERE pending > 0 ORDER BY pending DESC, seat_id",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?
    .iter()
    .map(|row| MintShare {
        seat_id: row.get("seat_id"),
        coins: row.get("pending"),
    })
    .collect();
    let total: i64 = shares.iter().map(|share| share.coins).sum();
    if total == 0 {
        return Ok((0, Vec::new()));
    }
    sqlx::query("UPDATE coin_mint_tray SET pending = 0, updated_at = ? WHERE pending > 0")
        .bind(stamp(now))
        .execute(&mut *conn)
        .await
        .map_err(storage)?;
    change_balance_tx(conn, GUILD_ACCOUNT, total, "mint_collect", None, now).await?;
    Ok((total, shares))
}

/// Takes `cost` from the total, collecting the tray first when that covers the shortfall.
async fn spend_with_auto_collect_tx(
    conn: &mut SqliteConnection,
    cost: i64,
    reason: &str,
    ref_id: &str,
    now: DateTime<Utc>,
) -> CoreResult<()> {
    let balance = balance_tx(conn, GUILD_ACCOUNT).await?;
    if balance < cost {
        let pending: i64 = sqlx::query_scalar("SELECT COALESCE(SUM(pending), 0) FROM coin_mint_tray")
            .fetch_one(&mut *conn)
            .await
            .map_err(storage)?;
        if balance + pending < cost {
            return Err(insufficient_coins(cost - balance - pending));
        }
        collect_tray_tx(conn, now).await?;
    }
    change_balance_tx(conn, GUILD_ACCOUNT, -cost, reason, Some(ref_id), now).await
}

fn is_creative(metadata: &Map<String, Value>) -> bool {
    metadata.get("creative").and_then(Value::as_bool) == Some(true)
}

/// Placed copies of priced pieces: `(id, asset_id, metadata)`.
async fn priced_objects_tx(
    conn: &mut SqliteConnection,
) -> CoreResult<Vec<(ObjectId, String, Map<String, Value>)>> {
    let priced = serde_json::to_string(&economy().furniture_prices.keys().collect::<Vec<_>>())?;
    let rows = sqlx::query(
        "SELECT id, asset_id, metadata_json FROM town_objects
         WHERE asset_id IN (SELECT value FROM json_each(?)) ORDER BY id",
    )
    .bind(priced)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?;
    rows.iter()
        .map(|row| {
            let raw: String = row.get("metadata_json");
            Ok((row.get("id"), row.get("asset_id"), serde_json::from_str(&raw)?))
        })
        .collect()
}

/// Counts of placed priced floor tiles and wall segments, keyed by style ID.
async fn priced_surface_counts_tx(conn: &mut SqliteConnection) -> CoreResult<BTreeMap<String, i64>> {
    let priced = serde_json::to_string(&economy().furniture_prices.keys().collect::<Vec<_>>())?;
    let mut counts = BTreeMap::new();
    for row in sqlx::query(
        "SELECT tile_kind AS style, COUNT(*) AS n FROM town_tiles
         WHERE tile_kind IN (SELECT value FROM json_each(?)) GROUP BY tile_kind
         UNION ALL
         SELECT style, COUNT(*) AS n FROM town_walls
         WHERE style IN (SELECT value FROM json_each(?)) GROUP BY style",
    )
    .bind(&priced)
    .bind(&priced)
    .fetch_all(&mut *conn)
    .await
    .map_err(storage)?
    {
        *counts.entry(row.get::<String, _>("style")).or_insert(0) += row.get::<i64, _>("n");
    }
    Ok(counts)
}

/// Priced furniture flags and floor/wall counts captured before a build edit.
pub(super) struct PricedBeforeEdit {
    pub objects: HashMap<ObjectId, (String, bool)>,
    pub surfaces: BTreeMap<String, i64>,
}

pub(super) async fn priced_before_edit_tx(
    conn: &mut SqliteConnection,
) -> CoreResult<PricedBeforeEdit> {
    let objects = priced_objects_tx(conn)
        .await?
        .into_iter()
        .map(|(id, asset_id, metadata)| {
            let creative = is_creative(&metadata);
            (id, (asset_id, creative))
        })
        .collect();
    let surfaces = priced_surface_counts_tx(conn).await?;
    Ok(PricedBeforeEdit { objects, surfaces })
}

async fn owned_counts_tx(conn: &mut SqliteConnection) -> CoreResult<HashMap<String, i64>> {
    let rows = sqlx::query("SELECT asset_id, owned FROM furniture_ownership")
        .fetch_all(&mut *conn)
        .await
        .map_err(storage)?;
    Ok(rows
        .iter()
        .map(|row| (row.get("asset_id"), row.get("owned")))
        .collect())
}

async fn add_owned_tx(
    conn: &mut SqliteConnection,
    asset_id: &str,
    copies: i64,
    now: DateTime<Utc>,
) -> CoreResult<()> {
    sqlx::query(
        "INSERT INTO furniture_ownership (asset_id, owned, updated_at) VALUES (?1, MAX(0, ?2), ?3)
         ON CONFLICT(asset_id) DO UPDATE SET owned = MAX(0, owned + ?2), updated_at = ?3",
    )
    .bind(asset_id)
    .bind(copies)
    .bind(stamp(now))
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    Ok(())
}

fn placed_paid_counts(objects: &[(ObjectId, String, Map<String, Value>)]) -> BTreeMap<String, i64> {
    let mut counts = BTreeMap::new();
    for (_, asset_id, metadata) in objects {
        if !is_creative(metadata) {
            *counts.entry(asset_id.clone()).or_insert(0) += 1;
        }
    }
    counts
}

/// Coin side of a forward build edit, inside its transaction. New furniture copies follow Creative
/// Mode, existing ones keep their flag, and paid copies beyond `owned` are bought as one total.
/// Priced floor tiles and wall segments follow the same per-copy and spare rules from their net
/// count increase, so existing or Creative-painted surfaces never trigger retroactive charges. A
/// total above `max_coins` is refused with `PRICE_CHANGED`.
pub(super) async fn settle_furniture_tx(
    conn: &mut SqliteConnection,
    before: &PricedBeforeEdit,
    creative_mode: bool,
    max_coins: u64,
    now: DateTime<Utc>,
) -> CoreResult<Vec<FurniturePurchase>> {
    let mut objects = priced_objects_tx(conn).await?;
    for (id, asset_id, metadata) in &mut objects {
        let creative = before
            .objects
            .get(id)
            .filter(|(before_asset, _)| before_asset == asset_id)
            .map_or(creative_mode, |(_, creative)| *creative);
        if creative == is_creative(metadata) {
            continue;
        }
        if creative {
            metadata.insert("creative".into(), Value::Bool(true));
        } else {
            metadata.remove("creative");
        }
        sqlx::query("UPDATE town_objects SET metadata_json = ? WHERE id = ?")
            .bind(serde_json::to_string(metadata)?)
            .bind(id.as_str())
            .execute(&mut *conn)
            .await
            .map_err(storage)?;
    }
    let owned = owned_counts_tx(conn).await?;
    let mut purchases: Vec<FurniturePurchase> = placed_paid_counts(&objects)
        .into_iter()
        .filter_map(|(asset_id, placed)| {
            let copies = placed - owned.get(&asset_id).copied().unwrap_or(0);
            (copies > 0).then(|| FurniturePurchase {
                coins: copies * furniture_price(&asset_id),
                asset_id,
                copies,
            })
        })
        .collect();
    if !creative_mode {
        for (style_id, after_count) in priced_surface_counts_tx(conn).await? {
            let before_count = before.surfaces.get(&style_id).copied().unwrap_or(0);
            let added = after_count - before_count;
            if added <= 0 {
                continue;
            }
            let spares = (owned.get(&style_id).copied().unwrap_or(0) - before_count).max(0);
            let copies = added - spares;
            if copies > 0 {
                purchases.push(FurniturePurchase {
                    coins: copies * furniture_price(&style_id),
                    asset_id: style_id,
                    copies,
                });
            }
        }
    }
    let cost: i64 = purchases.iter().map(|purchase| purchase.coins).sum();
    if u64::try_from(cost).unwrap_or(0) > max_coins {
        return Err(CoreError::rejected(
            RejectionCode::PriceChanged,
            format!("this now costs {cost} coins, more than the {max_coins} confirmed"),
        ));
    }
    if cost > 0 {
        let ref_id = format!("build-{}", Uuid::new_v4().simple());
        spend_with_auto_collect_tx(conn, cost, "furniture_purchase", &ref_id, now).await?;
    }
    for purchase in &purchases {
        add_owned_tx(conn, &purchase.asset_id, purchase.copies, now).await?;
    }
    Ok(purchases)
}

/// Undo side: refunds the edit's purchases in full and lowers `owned`. Undo never charges, so
/// copies an undo puts back are always covered.
pub(super) async fn refund_furniture_tx(
    conn: &mut SqliteConnection,
    purchases: &[FurniturePurchase],
    now: DateTime<Utc>,
) -> CoreResult<()> {
    for purchase in purchases {
        add_owned_tx(conn, &purchase.asset_id, -purchase.copies, now).await?;
    }
    let refund: i64 = purchases.iter().map(|purchase| purchase.coins).sum();
    if refund > 0 {
        change_balance_tx(conn, GUILD_ACCOUNT, refund, "furniture_refund", None, now).await?;
    }
    let objects = priced_objects_tx(conn).await?;
    let owned = owned_counts_tx(conn).await?;
    for (asset_id, placed) in placed_paid_counts(&objects) {
        let missing = placed - owned.get(&asset_id).copied().unwrap_or(0);
        if missing > 0 {
            add_owned_tx(conn, &asset_id, missing, now).await?;
        }
    }
    Ok(())
}

/// Footprint (rot 0) for the occupancy check; pieces not listed cover one tile.
fn footprint(asset_id: &str) -> (i32, i32) {
    match asset_id {
        COIN_MINT_ASSET_ID | "coding_desk" | "browser_bay" | "research_nook" => (2, 1),
        "prop_sofa" | "prop_coffee_bar" | "prop_divider" => (1, 2),
        _ => (1, 1),
    }
}

/// Tiles a footprint covers, turning around its anchor tile like the web's `rotOffset`.
fn footprint_cells(gx: i32, gz: i32, rot: i64, (w, h): (i32, i32)) -> Vec<(i32, i32)> {
    let mut cells = Vec::with_capacity((w * h) as usize);
    for i in 0..w {
        for j in 0..h {
            let (dx, dz) = match rot.rem_euclid(4) {
                0 => (i, j),
                1 => (-j, i),
                2 => (-i, -j),
                _ => (j, -i),
            };
            cells.push((gx + dx, gz + dz));
        }
    }
    cells
}

/// Free spot for the Mint: the row nearest the back wall first, then nearest the wall's middle.
fn mint_spot(tiles: &HashSet<(i32, i32)>, occupied: &HashSet<(i32, i32)>) -> Option<(i32, i32)> {
    let min_gx = tiles.iter().map(|&(gx, _)| gx).min()?;
    let max_gx = tiles.iter().map(|&(gx, _)| gx).max()?;
    let min_gz = tiles.iter().map(|&(_, gz)| gz).min()?;
    let middle = min_gx + max_gx + 1;
    tiles
        .iter()
        .copied()
        .filter(|&(gx, gz)| {
            footprint_cells(gx, gz, 0, footprint(COIN_MINT_ASSET_ID))
                .iter()
                .all(|cell| tiles.contains(cell) && !occupied.contains(cell))
        })
        .min_by_key(|&(gx, gz)| (gz - min_gz, (2 * gx + 2 - middle).abs(), gx))
}

impl SqliteStore {
    /// Places the Coin Mint near the back wall when the guildhouse has none.
    pub async fn ensure_coin_mint(&self) -> CoreResult<Option<ObjectId>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let existing: Option<String> =
            sqlx::query_scalar("SELECT id FROM town_objects WHERE asset_id = ? ORDER BY id LIMIT 1")
                .bind(COIN_MINT_ASSET_ID)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?;
        if existing.is_some() {
            return Ok(existing);
        }
        let tiles: HashSet<(i32, i32)> = sqlx::query_as("SELECT gx, gz FROM town_tiles")
            .fetch_all(&mut *tx)
            .await
            .map_err(storage)?
            .into_iter()
            .collect();
        let objects: Vec<(String, String, i32, i32, i64)> = sqlx::query_as(
            "SELECT kind, asset_id, gx, gz, rot FROM town_objects WHERE kind != 'rug_pod'",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        let occupied: HashSet<(i32, i32)> = objects
            .iter()
            .flat_map(|(_, asset_id, gx, gz, rot)| {
                footprint_cells(*gx, *gz, *rot, footprint(asset_id))
            })
            .collect();
        let Some((gx, gz)) = mint_spot(&tiles, &occupied) else {
            return Ok(None);
        };
        let taken: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM town_objects WHERE id = ?)")
            .bind(COIN_MINT_OBJECT_ID)
            .fetch_one(&mut *tx)
            .await
            .map_err(storage)?;
        let id = if taken {
            format!("obj-coin-mint-{}", Uuid::new_v4().simple())
        } else {
            COIN_MINT_OBJECT_ID.to_owned()
        };
        sqlx::query(
            "INSERT INTO town_objects (id, kind, asset_id, gx, gz, rot, project_id, metadata_json)
             VALUES (?, 'decor', ?, ?, ?, 0, NULL, '{\"label\":\"Coin Mint\"}')",
        )
        .bind(&id)
        .bind(COIN_MINT_ASSET_ID)
        .bind(gx)
        .bind(gz)
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(Some(id))
    }

    /// Everything persisted about coins, read in one transaction.
    pub async fn load_coin_ledgers(&self) -> CoreResult<CoinLedgers> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let balance = balance_tx(&mut tx, GUILD_ACCOUNT).await?;
        let tray: Vec<(SeatId, i64, i64)> = sqlx::query_as(
            "SELECT seat_id, pending, minted_total FROM coin_mint_tray ORDER BY pending DESC, seat_id",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?;
        let mint_object_id: Option<ObjectId> =
            sqlx::query_scalar("SELECT id FROM town_objects WHERE asset_id = ? ORDER BY id LIMIT 1")
                .bind(COIN_MINT_ASSET_ID)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?;

        let objects = priced_objects_tx(&mut tx).await?;
        let mut placed = placed_paid_counts(&objects);
        for (style_id, count) in priced_surface_counts_tx(&mut tx).await? {
            *placed.entry(style_id).or_insert(0) += count;
        }
        let owned = owned_counts_tx(&mut tx).await?;
        let furniture: Vec<FurnitureOwnership> = economy()
            .furniture_prices
            .keys()
            .map(|asset_id| {
                let owned = owned.get(asset_id).copied().unwrap_or(0);
                let placed_paid = placed.get(asset_id).copied().unwrap_or(0);
                FurnitureOwnership {
                    asset_id: asset_id.clone(),
                    owned,
                    placed_paid,
                    spares: (owned - placed_paid).max(0),
                }
            })
            .collect();

        let purses = sqlx::query(
            "SELECT account_id, balance, last_pocket_at FROM coin_accounts
             WHERE account_id LIKE 'seat:%' ORDER BY account_id",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?
        .iter()
        .map(|row| {
            let account: String = row.get("account_id");
            let last: Option<String> = row.get("last_pocket_at");
            Ok(AgentPurse {
                seat_id: account.trim_start_matches("seat:").to_owned(),
                coins: row.get("balance"),
                last_pocket_at: last.as_deref().map(parse_rfc3339).transpose()?,
            })
        })
        .collect::<CoreResult<Vec<_>>>()?;

        let minted: HashMap<&str, i64> = tray
            .iter()
            .map(|(seat, _, total)| (seat.as_str(), *total))
            .collect();
        let mut treat_counts: HashMap<SeatId, BTreeMap<TreatKind, i64>> = HashMap::new();
        let mut last_treats: HashMap<SeatId, String> = HashMap::new();
        for row in sqlx::query(
            "SELECT seat_id, treat, COUNT(*) AS given, MAX(created_at) AS last_at FROM treats
             WHERE undone_at IS NULL GROUP BY seat_id, treat",
        )
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?
        {
            let seat_id: SeatId = row.get("seat_id");
            let raw: String = row.get("treat");
            let last_at: String = row.get("last_at");
            if let Some(kind) = TreatKind::parse(&raw) {
                treat_counts
                    .entry(seat_id.clone())
                    .or_default()
                    .insert(kind, row.get("given"));
            }
            let latest = last_treats.entry(seat_id).or_default();
            if last_at > *latest {
                *latest = last_at;
            }
        }
        let bests: HashMap<SeatId, i64> =
            sqlx::query_as("SELECT seat_id, MAX(score) FROM arcade_scores GROUP BY seat_id")
                .fetch_all(&mut *tx)
                .await
                .map_err(storage)?
                .into_iter()
                .collect();
        let seat_ids: Vec<SeatId> =
            sqlx::query_scalar("SELECT seat_id FROM seat_instances ORDER BY seat_id")
                .fetch_all(&mut *tx)
                .await
                .map_err(storage)?;
        let careers = seat_ids
            .into_iter()
            .map(|seat_id| {
                let mut treats: BTreeMap<TreatKind, i64> =
                    TreatKind::ALL.into_iter().map(|kind| (kind, 0)).collect();
                if let Some(counts) = treat_counts.remove(&seat_id) {
                    treats.extend(counts);
                }
                Ok(AgentCareer {
                    coins_minted: minted.get(seat_id.as_str()).copied().unwrap_or(0),
                    arcade_best: bests.get(&seat_id).copied(),
                    last_treat_at: last_treats
                        .get(&seat_id)
                        .map(|raw| parse_rfc3339(raw))
                        .transpose()?,
                    treats,
                    seat_id,
                })
            })
            .collect::<CoreResult<Vec<_>>>()?;

        let mut boards: BTreeMap<ObjectId, Vec<ArcadeScore>> = BTreeMap::new();
        for row in sqlx::query(
            "SELECT object_id, seat_id, score, style, cleared, created_at FROM (
                 SELECT s.*, ROW_NUMBER() OVER (
                     PARTITION BY s.object_id ORDER BY s.score DESC, s.created_at ASC
                 ) AS place
                 FROM arcade_scores s JOIN town_objects o ON o.id = s.object_id
             ) WHERE place <= ? ORDER BY object_id, place",
        )
        .bind(economy().arcade.board_size)
        .fetch_all(&mut *tx)
        .await
        .map_err(storage)?
        {
            let style: String = row.get("style");
            let created: String = row.get("created_at");
            boards
                .entry(row.get("object_id"))
                .or_default()
                .push(ArcadeScore {
                    seat_id: row.get("seat_id"),
                    score: row.get("score"),
                    style: ArcadePlayStyle::parse(&style).ok_or_else(|| {
                        CoreError::Storage(format!("unknown arcade style `{style}`"))
                    })?,
                    cleared: row.get::<i64, _>("cleared") == 1,
                    at: parse_rfc3339(&created)?,
                });
        }
        let arcade_boards = boards
            .into_iter()
            .map(|(object_id, best)| ArcadeBoard { object_id, best })
            .collect();
        tx.commit().await.map_err(storage)?;
        Ok(CoinLedgers {
            balance,
            tray,
            mint_object_id,
            furniture,
            purses,
            careers,
            arcade_boards,
        })
    }

    /// Adds minted coins to the tray: `pending` and the lifetime `minted_total` both grow.
    pub async fn flush_minted_coins(
        &self,
        minted: &[(SeatId, i64)],
        now: DateTime<Utc>,
    ) -> CoreResult<()> {
        if minted.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await.map_err(storage)?;
        for (seat_id, coins) in minted {
            sqlx::query(
                "INSERT INTO coin_mint_tray (seat_id, pending, minted_total, updated_at) VALUES (?1, ?2, ?2, ?3)
                 ON CONFLICT(seat_id) DO UPDATE SET pending = pending + ?2,
                     minted_total = minted_total + ?2, updated_at = ?3",
            )
            .bind(seat_id)
            .bind(coins)
            .bind(stamp(now))
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        }
        tx.commit().await.map_err(storage)
    }

    /// Moves the whole tray into the total. Returns the coins collected and who minted them.
    pub async fn collect_mint_tray(&self, now: DateTime<Utc>) -> CoreResult<(i64, Vec<MintShare>)> {
        self.collect_mint_tray_authorized(&Principal::Desktop, now).await
    }

    /// `collect_mint_tray` for `principal`, whose grant is rechecked inside the write.
    pub async fn collect_mint_tray_authorized(
        &self,
        principal: &Principal,
        now: DateTime<Utc>,
    ) -> CoreResult<(i64, Vec<MintShare>)> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        verify_coin_spender_tx(&mut tx, principal, SPEND_AND_READ).await?;
        let collected = collect_tray_tx(&mut tx, now).await?;
        tx.commit().await.map_err(storage)?;
        Ok(collected)
    }

    /// Coins in one agent's purse.
    pub async fn purse_coins(&self, seat_id: &str) -> CoreResult<i64> {
        let mut conn = self.pool.acquire().await.map_err(storage)?;
        balance_tx(&mut conn, &seat_account(seat_id)).await
    }

    /// Gives a teammate a gift from `from`'s purse. The payment, the teammate's coins (for a
    /// treat) and the notice commit together, so a gift is never paid for and lost.
    pub async fn give_peer_gift(
        &self,
        from: &str,
        to: &str,
        gift: GiftKind,
        note: Option<&str>,
        now: DateTime<Utc>,
    ) -> CoreResult<PeerGift> {
        let note = clean_note(note)?;
        let gift_id = format!("gift-{}", Uuid::new_v4().simple());
        let price = gift.price();
        let received = if gift.treat().is_some() { price } else { 0 };
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let giver = seat_account(from);
        if price > 0 {
            let reason = if received > 0 { "treat" } else { "outing" };
            change_balance_tx(&mut tx, &giver, -price, reason, Some(&gift_id), now).await?;
        }
        if received > 0 {
            let account = seat_account(to);
            change_balance_tx(&mut tx, &account, received, "treat", Some(&gift_id), now).await?;
        }
        let notice = NewNotice::peer_gift(to, from, &gift_id, gift, received, note.as_deref());
        let Some(notice) = super::mailbox::deliver_notice_tx(&mut tx, &notice, now).await? else {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                format!("seat `{to}` not found"),
            ));
        };
        let coins_left = balance_tx(&mut tx, &giver).await?;
        tx.commit().await.map_err(storage)?;
        Ok(PeerGift {
            gift_id,
            coins_left,
            notice,
        })
    }

    /// Moves a treat's coins from the total to the agent's purse. A headpat within 3 s of the
    /// last one for that agent is rejected (`CONFLICT`) without revealing the earlier record.
    pub async fn give_treat(
        &self,
        request: &GiveTreatRequest,
        now: DateTime<Utc>,
    ) -> CoreResult<TreatRecord> {
        self.give_treat_authorized(&Principal::Desktop, request, now)
            .await
    }

    /// `give_treat` for `principal`, whose grant is rechecked inside the write.
    pub async fn give_treat_authorized(
        &self,
        principal: &Principal,
        request: &GiveTreatRequest,
        now: DateTime<Utc>,
    ) -> CoreResult<TreatRecord> {
        Ok(self
            .give_treat_with_notice_authorized(principal, request, now)
            .await?
            .0)
    }

    /// `give_treat_authorized` that also returns the notice it wrote, in the same transaction, to
    /// the agent's mailbox and project Whiteboard. The notice never wakes the agent.
    pub async fn give_treat_with_notice_authorized(
        &self,
        principal: &Principal,
        request: &GiveTreatRequest,
        now: DateTime<Utc>,
    ) -> CoreResult<(TreatRecord, Option<NoticeDelivery>)> {
        let note = clean_note(request.note.as_deref())?;
        let mut tx = self.pool.begin().await.map_err(storage)?;
        verify_coin_spender_tx(&mut tx, principal, SPEND).await?;
        let seat_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM seat_instances WHERE seat_id = ?)")
                .bind(&request.seat_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        if !seat_exists {
            return Err(CoreError::rejected(
                RejectionCode::SeatNotFound,
                format!("seat `{}` not found", request.seat_id),
            ));
        }
        if request.treat == TreatKind::Headpat {
            let recent: Option<String> = sqlx::query_scalar(
                "SELECT created_at FROM treats
                 WHERE seat_id = ? AND treat = 'headpat' AND undone_at IS NULL
                 ORDER BY created_at DESC LIMIT 1",
            )
            .bind(&request.seat_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(storage)?;
            if let Some(recent) = recent.as_deref().map(parse_rfc3339).transpose()? {
                if (now - recent).num_milliseconds() < HEADPAT_COOLDOWN_MS {
                    return Err(CoreError::rejected(
                        RejectionCode::Conflict,
                        "headpat cooldown",
                    ));
                }
            }
        }
        let coins = request.treat.price();
        let treat_id = Uuid::new_v4().to_string();
        if coins > 0 {
            let balance = balance_tx(&mut tx, GUILD_ACCOUNT).await?;
            if balance < coins {
                return Err(insufficient_coins(coins - balance));
            }
            change_balance_tx(&mut tx, GUILD_ACCOUNT, -coins, "treat", Some(&treat_id), now)
                .await?;
            change_balance_tx(
                &mut tx,
                &seat_account(&request.seat_id),
                coins,
                "treat",
                Some(&treat_id),
                now,
            )
            .await?;
        }
        sqlx::query(
            "INSERT INTO treats (treat_id, seat_id, treat, coins, note, created_at, undone_at)
             VALUES (?, ?, ?, ?, ?, ?, NULL)",
        )
        .bind(&treat_id)
        .bind(&request.seat_id)
        .bind(request.treat.as_str())
        .bind(coins)
        .bind(&note)
        .bind(stamp(now))
        .execute(&mut *tx)
        .await
        .map_err(storage)?;
        let notice = NewNotice::treat(
            &request.seat_id,
            &treat_id,
            request.treat,
            coins,
            note.as_deref(),
        );
        let delivery = super::mailbox::deliver_notice_tx(&mut tx, &notice, now).await?;
        tx.commit().await.map_err(storage)?;
        let record = TreatRecord {
            treat_id,
            seat_id: request.seat_id.clone(),
            treat: request.treat,
            coins,
            note,
            created_at: now,
            undo_until_ms: None,
        };
        Ok((with_undo_window(record, now), delivery))
    }

    /// Takes a treat back within its undo window, while the purse still holds its coins.
    pub async fn undo_treat(&self, treat_id: &str, now: DateTime<Utc>) -> CoreResult<TreatRecord> {
        self.undo_treat_authorized(&Principal::Desktop, treat_id, now)
            .await
    }

    /// `undo_treat` for `principal`, whose grant is rechecked inside the write.
    pub async fn undo_treat_authorized(
        &self,
        principal: &Principal,
        treat_id: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<TreatRecord> {
        Ok(self
            .undo_treat_with_retraction_authorized(principal, treat_id, now)
            .await?
            .0)
    }

    /// `undo_treat_authorized` that also removes the treat's mailbox item and Whiteboard notice in
    /// the same transaction, so the agent never learns of an undone treat.
    pub async fn undo_treat_with_retraction_authorized(
        &self,
        principal: &Principal,
        treat_id: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<(TreatRecord, NoticeRetraction)> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        verify_coin_spender_tx(&mut tx, principal, SPEND_AND_READ).await?;
        let row = sqlx::query(
            "SELECT treat_id, seat_id, treat, coins, note, created_at, undone_at FROM treats WHERE treat_id = ?",
        )
        .bind(treat_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(storage)?
        .ok_or_else(|| CoreError::NotFound(format!("treat `{treat_id}`")))?;
        let undone: Option<String> = row.get("undone_at");
        let record = treat_from_row(&row, now)?;
        if undone.is_some() || record.undo_until_ms.is_none() {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "this treat can no longer be undone",
            ));
        }
        if record.coins > 0 {
            let account = seat_account(&record.seat_id);
            if balance_tx(&mut tx, &account).await? < record.coins {
                return Err(CoreError::rejected(
                    RejectionCode::Conflict,
                    "the agent already spent this treat",
                ));
            }
            change_balance_tx(&mut tx, &account, -record.coins, "treat_undo", Some(treat_id), now)
                .await?;
            change_balance_tx(
                &mut tx,
                GUILD_ACCOUNT,
                record.coins,
                "treat_undo",
                Some(treat_id),
                now,
            )
            .await?;
        }
        sqlx::query("UPDATE treats SET undone_at = ? WHERE treat_id = ?")
            .bind(stamp(now))
            .bind(treat_id)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        let retraction = super::mailbox::retract_notices_tx(
            &mut tx,
            &[MailboxKind::TreatReceived, MailboxKind::HeadpatReceived],
            treat_id,
        )
        .await?;
        tx.commit().await.map_err(storage)?;
        Ok((
            TreatRecord {
                undo_until_ms: None,
                ..record
            },
            retraction,
        ))
    }

    /// An agent's treats that still stand (undone ones excluded), newest first.
    pub async fn list_treats(
        &self,
        seat_id: &str,
        limit: u32,
        now: DateTime<Utc>,
    ) -> CoreResult<Vec<TreatRecord>> {
        sqlx::query(
            "SELECT treat_id, seat_id, treat, coins, note, created_at, undone_at FROM treats
             WHERE seat_id = ? AND undone_at IS NULL ORDER BY created_at DESC, treat_id LIMIT ?",
        )
        .bind(seat_id)
        .bind(limit.clamp(1, MAX_TREAT_LIST))
        .fetch_all(&self.pool)
        .await
        .map_err(storage)?
        .iter()
        .map(|row| treat_from_row(row, now))
        .collect()
    }

    /// Pays pocket money when the agent has had none for the interval. Returns the coins paid.
    pub async fn pay_pocket_money(
        &self,
        seat_id: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<Option<i64>> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let seat_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM seat_instances WHERE seat_id = ?)")
                .bind(seat_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        if !seat_exists {
            return Ok(None);
        }
        let account = seat_account(seat_id);
        let last: Option<String> =
            sqlx::query_scalar("SELECT last_pocket_at FROM coin_accounts WHERE account_id = ?")
                .bind(&account)
                .fetch_optional(&mut *tx)
                .await
                .map_err(storage)?
                .flatten();
        if let Some(last) = last {
            let elapsed = now - parse_rfc3339(&last)?;
            if elapsed.num_seconds() < economy().pocket_money.interval_secs {
                return Ok(None);
            }
        }
        let coins = pocket_money_coins();
        change_balance_tx(&mut tx, &account, coins, "pocket_money", None, now).await?;
        sqlx::query("UPDATE coin_accounts SET last_pocket_at = ? WHERE account_id = ?")
            .bind(stamp(now))
            .bind(&account)
            .execute(&mut *tx)
            .await
            .map_err(storage)?;
        tx.commit().await.map_err(storage)?;
        Ok(Some(coins))
    }

    /// Pays for an outing from the agent's purse. `false` when the purse is short.
    pub async fn spend_purse(
        &self,
        seat_id: &str,
        coins: i64,
        outing_id: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<bool> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let account = seat_account(seat_id);
        if balance_tx(&mut tx, &account).await? < coins {
            return Ok(false);
        }
        change_balance_tx(&mut tx, &account, -coins, "outing", Some(outing_id), now).await?;
        tx.commit().await.map_err(storage)?;
        Ok(true)
    }

    /// Returns a cancelled outing's coins to the purse (the seat may be gone by now).
    pub async fn refund_purse(
        &self,
        seat_id: &str,
        coins: i64,
        outing_id: &str,
        now: DateTime<Utc>,
    ) -> CoreResult<()> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        let seat_exists: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM seat_instances WHERE seat_id = ?)")
                .bind(seat_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(storage)?;
        let account = if seat_exists {
            seat_account(seat_id)
        } else {
            GUILD_ACCOUNT.to_owned()
        };
        change_balance_tx(&mut tx, &account, coins, "outing_refund", Some(outing_id), now).await?;
        tx.commit().await.map_err(storage)
    }

    /// Best score on one arcade machine, 0 before the first match.
    pub async fn arcade_best(&self, object_id: &str) -> CoreResult<i64> {
        sqlx::query_scalar("SELECT COALESCE(MAX(score), 0) FROM arcade_scores WHERE object_id = ?")
            .bind(object_id)
            .fetch_one(&self.pool)
            .await
            .map_err(storage)
    }

    /// Records a match and prunes the machine to its top scores plus each agent's best.
    pub async fn record_arcade_score(
        &self,
        object_id: &str,
        seat_id: &str,
        score: i64,
        style: ArcadePlayStyle,
        cleared: bool,
        now: DateTime<Utc>,
    ) -> CoreResult<()> {
        let mut tx = self.pool.begin().await.map_err(storage)?;
        insert_arcade_score_tx(&mut tx, object_id, seat_id, score, style, cleared, now).await?;
        tx.commit().await.map_err(storage)
    }

    /// Records a finished match in one transaction: reads the machine's best, stores the score,
    /// and when it strictly beats that best writes the `arcade_record` notice. Nothing is written
    /// (and no record is reported) when any step fails.
    #[allow(clippy::too_many_arguments)]
    pub async fn record_arcade_match(
        &self,
        object_id: &str,
        seat_id: &str,
        outing_id: &str,
        score: i64,
        style: ArcadePlayStyle,
        cleared: bool,
        now: DateTime<Utc>,
    ) -> CoreResult<ArcadeMatchRecord> {
        let mut tx = self
            .pool
            .begin_with("BEGIN IMMEDIATE")
            .await
            .map_err(storage)?;
        let previous_best: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(score), 0) FROM arcade_scores WHERE object_id = ?",
        )
        .bind(object_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(storage)?;
        insert_arcade_score_tx(&mut tx, object_id, seat_id, score, style, cleared, now).await?;
        let new_best = score > previous_best;
        let notice = if new_best {
            let notice =
                NewNotice::arcade_record(seat_id, outing_id, object_id, score, previous_best);
            super::mailbox::deliver_notice_tx(&mut tx, &notice, now).await?
        } else {
            None
        };
        tx.commit().await.map_err(storage)?;
        Ok(ArcadeMatchRecord {
            new_best,
            previous_best,
            notice,
        })
    }

    /// Seats with a prompt waiting in their queue.
    pub async fn seats_with_queued_operations(&self) -> CoreResult<HashSet<SeatId>> {
        let seats: Vec<SeatId> =
            sqlx::query_scalar("SELECT DISTINCT seat_id FROM operations WHERE state = 'queued'")
                .fetch_all(&self.pool)
                .await
                .map_err(storage)?;
        Ok(seats.into_iter().collect())
    }
}

fn with_undo_window(mut record: TreatRecord, now: DateTime<Utc>) -> TreatRecord {
    let until = record.created_at.timestamp_millis() + economy().treat_undo_secs * 1000;
    record.undo_until_ms = (now.timestamp_millis() < until).then_some(until);
    record
}

fn treat_from_row(row: &sqlx::sqlite::SqliteRow, now: DateTime<Utc>) -> CoreResult<TreatRecord> {
    let raw: String = row.get("treat");
    let created: String = row.get("created_at");
    let undone: Option<String> = row.get("undone_at");
    let record = TreatRecord {
        treat_id: row.get("treat_id"),
        seat_id: row.get("seat_id"),
        treat: TreatKind::parse(&raw)
            .ok_or_else(|| CoreError::Storage(format!("unknown treat `{raw}`")))?,
        coins: row.get("coins"),
        note: row.get("note"),
        created_at: parse_rfc3339(&created)?,
        undo_until_ms: None,
    };
    Ok(if undone.is_some() {
        record
    } else {
        with_undo_window(record, now)
    })
}

/// What [`SqliteStore::record_arcade_match`] stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArcadeMatchRecord {
    /// The score strictly beat the machine's best.
    pub new_best: bool,
    /// The machine's best before this match (`0` before the first).
    pub previous_best: i64,
    /// The `arcade_record` notice, when there is a new best and the seat still exists.
    pub notice: Option<NoticeDelivery>,
}

/// Inserts a score and prunes the machine to its top scores plus each agent's best.
async fn insert_arcade_score_tx(
    conn: &mut SqliteConnection,
    object_id: &str,
    seat_id: &str,
    score: i64,
    style: ArcadePlayStyle,
    cleared: bool,
    now: DateTime<Utc>,
) -> CoreResult<()> {
    sqlx::query(
        "INSERT INTO arcade_scores (score_id, object_id, seat_id, score, style, cleared, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(object_id)
    .bind(seat_id)
    .bind(score)
    .bind(style.as_str())
    .bind(i64::from(cleared))
    .bind(stamp(now))
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    sqlx::query(
        "DELETE FROM arcade_scores WHERE object_id = ?1
           AND score_id NOT IN (
               SELECT score_id FROM arcade_scores WHERE object_id = ?1
               ORDER BY score DESC, created_at ASC LIMIT ?2)
           AND score_id NOT IN (
               SELECT score_id FROM (
                   SELECT score_id, ROW_NUMBER() OVER (
                       PARTITION BY seat_id ORDER BY score DESC, created_at ASC
                   ) AS place FROM arcade_scores
               ) WHERE place = 1)",
    )
    .bind(object_id)
    .bind(economy().arcade.board_size)
    .execute(&mut *conn)
    .await
    .map_err(storage)?;
    Ok(())
}
