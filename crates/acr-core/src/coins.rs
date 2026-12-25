//! Guild coin economy (docs/design/guild-coin-economy.md): the shared numbers, the wire types
//! mirroring `packages/shared-types/src/coins.ts`, agent play styles and the arcade match generator.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::ids::{ObjectId, SeatId};

/// The one table of economy numbers, shared with the TypeScript side.
const COIN_ECONOMY_JSON: &str =
    include_str!("../../../packages/shared-types/src/coinEconomy.json");

pub const COIN_MINT_ASSET_ID: &str = "coin_mint";
/// Object id of the Mint placed with a new guildhouse.
pub const COIN_MINT_OBJECT_ID: &str = "obj-coin-mint";
/// The Guild Master's shared total in `coin_accounts`.
pub const GUILD_ACCOUNT: &str = "guild";
/// Always 1 until Mint levels ship.
pub const MINT_LEVEL: i64 = 1;

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Footprint {
    pub w: i32,
    pub h: i32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PocketMoneyNumbers {
    pub coins: i64,
    pub interval_secs: i64,
    pub per_mint_level: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutingNumbers {
    pub coffee: i64,
    pub gift: i64,
    pub arcade: i64,
    pub long_turn_secs: i64,
    pub idle_cooldown_secs: i64,
    pub presence_lease_secs: i64,
    pub walk_allowance_secs: i64,
    pub coffee_secs: i64,
    pub max_spectators: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArcadeNumbers {
    pub match_secs: i64,
    pub board_size: i64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoinEconomy {
    pub welcome_gift: i64,
    pub mint_coins_per_second: i64,
    pub mint_idle_cutoff_secs: i64,
    pub mint_flush_secs: u64,
    pub bubble_threshold: i64,
    pub mint_asset_id: String,
    pub mint_footprint: Footprint,
    pub pocket_money: PocketMoneyNumbers,
    pub treat_undo_secs: i64,
    pub treats: BTreeMap<TreatKind, i64>,
    pub outings: OutingNumbers,
    pub arcade: ArcadeNumbers,
    pub furniture_prices: BTreeMap<String, i64>,
}

/// Economy numbers parsed once from `coinEconomy.json`.
pub fn economy() -> &'static CoinEconomy {
    static ECONOMY: OnceLock<CoinEconomy> = OnceLock::new();
    ECONOMY.get_or_init(|| {
        serde_json::from_str(COIN_ECONOMY_JSON).expect("coinEconomy.json matches CoinEconomy")
    })
}

/// Price of one copy of a priced furniture piece, or 0 when it is always free.
pub fn furniture_price(asset_id: &str) -> i64 {
    economy()
        .furniture_prices
        .get(asset_id)
        .copied()
        .unwrap_or(0)
}

pub fn seat_account(seat_id: &str) -> String {
    format!("seat:{seat_id}")
}

/// Pocket money paid for the first finished turn in each interval.
pub fn pocket_money_coins() -> i64 {
    let pocket = &economy().pocket_money;
    pocket.coins + pocket.per_mint_level * (MINT_LEVEL - 1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TreatKind {
    Headpat,
    HoneyScone,
    ManaParfait,
    MvpTrophy,
}

impl TreatKind {
    pub const ALL: [TreatKind; 4] = [
        TreatKind::Headpat,
        TreatKind::HoneyScone,
        TreatKind::ManaParfait,
        TreatKind::MvpTrophy,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Headpat => "headpat",
            Self::HoneyScone => "honey_scone",
            Self::ManaParfait => "mana_parfait",
            Self::MvpTrophy => "mvp_trophy",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == raw)
    }

    pub fn price(self) -> i64 {
        economy().treats.get(&self).copied().unwrap_or(0)
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Headpat => "Headpat",
            Self::HoneyScone => "Honey Scone",
            Self::ManaParfait => "Mana Parfait",
            Self::MvpTrophy => "MVP Trophy",
        }
    }
}

/// What one agent can give another with `world_give_gift`, paid from its own purse. A drink or snack
/// is spent at the café; the coins of a treat go to the teammate, as when the user gives one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GiftKind {
    Headpat,
    Coffee,
    Snack,
    HoneyScone,
    ManaParfait,
    MvpTrophy,
}

impl GiftKind {
    /// Cheapest first.
    pub const ALL: [GiftKind; 6] = [
        GiftKind::Headpat,
        GiftKind::Coffee,
        GiftKind::Snack,
        GiftKind::HoneyScone,
        GiftKind::ManaParfait,
        GiftKind::MvpTrophy,
    ];

    /// The treat this gift is, or `None` for a drink or snack from the café.
    pub fn treat(self) -> Option<TreatKind> {
        match self {
            Self::Headpat => Some(TreatKind::Headpat),
            Self::Coffee | Self::Snack => None,
            Self::HoneyScone => Some(TreatKind::HoneyScone),
            Self::ManaParfait => Some(TreatKind::ManaParfait),
            Self::MvpTrophy => Some(TreatKind::MvpTrophy),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Coffee => "coffee",
            Self::Snack => "snack",
            _ => self.treat().map_or("", TreatKind::as_str),
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|gift| gift.as_str() == raw)
    }

    pub fn price(self) -> i64 {
        match self {
            Self::Coffee => economy().outings.coffee,
            Self::Snack => economy().outings.gift,
            _ => self.treat().map_or(0, TreatKind::price),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArcadePlayStyle {
    Careful,
    Steady,
    Daring,
}

impl ArcadePlayStyle {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Careful => "careful",
            Self::Steady => "steady",
            Self::Daring => "daring",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        [Self::Careful, Self::Steady, Self::Daring]
            .into_iter()
            .find(|style| style.as_str() == raw)
    }

    /// Chance of a close call per beat.
    pub fn risk(self) -> f64 {
        match self {
            Self::Careful => 0.035,
            Self::Steady => 0.052,
            Self::Daring => 0.068,
        }
    }

    /// Streak length per multiplier step.
    pub fn step(self) -> u32 {
        match self {
            Self::Careful => 5,
            Self::Steady => 4,
            Self::Daring => 3,
        }
    }
}

/// Fixed per agent: FNV-1a of the seat id picks careful, steady or daring.
pub fn play_style_for_seat(seat_id: &str) -> ArcadePlayStyle {
    let hash = seat_id.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    match hash % 3 {
        0 => ArcadePlayStyle::Careful,
        1 => ArcadePlayStyle::Steady,
        _ => ArcadePlayStyle::Daring,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutingKind {
    Coffee,
    Snack,
    Gift,
    Arcade,
}

impl OutingKind {
    /// Price of an outing the daemon picks. A gift costs its [`GiftKind::price`] instead.
    pub fn cost(self) -> i64 {
        let outings = &economy().outings;
        match self {
            Self::Coffee | Self::Snack => outings.coffee,
            Self::Gift => 0,
            Self::Arcade => outings.arcade,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OutingPhase {
    Started,
    Finished,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintShare {
    pub seat_id: SeatId,
    pub coins: i64,
}

/// One agent's minting speed right now: its running turn plus running subagents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintRate {
    pub seat_id: SeatId,
    pub per_sec: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintState {
    pub pending: i64,
    pub rate_per_sec: i64,
    pub minting_agents: i64,
    pub as_of_ms: i64,
    pub shares: Vec<MintShare>,
    /// Agents minting right now, fastest first. Sums to `rate_per_sec`.
    #[serde(default)]
    pub rates: Vec<MintRate>,
    pub object_id: Option<ObjectId>,
    pub level: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FurnitureOwnership {
    pub asset_id: String,
    pub owned: i64,
    pub placed_paid: i64,
    pub spares: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPurse {
    pub seat_id: SeatId,
    pub coins: i64,
    pub last_pocket_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArcadeScore {
    pub seat_id: SeatId,
    pub score: i64,
    pub style: ArcadePlayStyle,
    pub cleared: bool,
    pub at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArcadeBoard {
    pub object_id: ObjectId,
    pub best: Vec<ArcadeScore>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCareer {
    pub seat_id: SeatId,
    pub treats: BTreeMap<TreatKind, i64>,
    pub coins_minted: i64,
    pub arcade_best: Option<i64>,
    pub last_treat_at: Option<DateTime<Utc>>,
}

/// One arcade match as every window replays it: `beats` are `[secondsFromStart, hit]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArcadeMatchScript {
    pub match_id: String,
    pub seed: u32,
    pub style: ArcadePlayStyle,
    pub step: u32,
    pub power: f64,
    pub beats: Vec<(f64, u8)>,
    pub over: f64,
    pub cleared: bool,
    pub score: i64,
    pub starts_at_ms: i64,
    pub best_before: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentOuting {
    pub outing_id: String,
    pub seat_id: SeatId,
    pub kind: OutingKind,
    pub object_id: ObjectId,
    pub target_seat_id: Option<SeatId>,
    /// What a gift outing carries to `target_seat_id`.
    #[serde(default)]
    pub gift: Option<GiftKind>,
    pub cost: i64,
    pub phase: OutingPhase,
    pub started_at: DateTime<Utc>,
    pub ends_at_ms: i64,
    #[serde(rename = "match")]
    pub arcade_match: Option<ArcadeMatchScript>,
    pub spectators: Vec<SeatId>,
    pub new_best: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoinState {
    /// Monotonic within one daemon epoch; bumps on every coin change.
    pub revision: u64,
    pub balance: i64,
    pub mint: MintState,
    pub furniture: Vec<FurnitureOwnership>,
    pub purses: Vec<AgentPurse>,
    pub careers: Vec<AgentCareer>,
    pub arcade_boards: Vec<ArcadeBoard>,
    pub outings: Vec<AgentOuting>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectMintResult {
    pub collected: i64,
    pub shares: Vec<MintShare>,
    pub state: CoinState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreatRecord {
    pub treat_id: String,
    pub seat_id: SeatId,
    pub treat: TreatKind,
    pub coins: i64,
    pub note: Option<String>,
    pub created_at: DateTime<Utc>,
    pub undo_until_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GiveTreatRequest {
    pub seat_id: SeatId,
    pub treat: TreatKind,
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoTreatRequest {
    pub treat_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CampusPresenceRequest {
    pub visible: bool,
}

/// `hash` from the arcade prototype: `Math.imul` is wrapping `u32` multiplication and `>>>` a
/// logical shift, so both sides draw the same match from a seed.
pub fn arcade_hash(a: u32, b: u32) -> f64 {
    let mut h = a.wrapping_add(101).wrapping_mul(2_654_435_761)
        ^ b.wrapping_add(7).wrapping_mul(1_597_334_677);
    h = (h ^ (h >> 15)).wrapping_mul(2_246_822_519);
    f64::from(h ^ (h >> 13)) / 4_294_967_296.0
}

/// A generated match at full precision; `script` rounds it for the wire.
#[derive(Debug, Clone, PartialEq)]
pub struct ArcadeMatch {
    pub seed: u32,
    pub style: ArcadePlayStyle,
    /// `(secondsFromStart, hit)`.
    pub beats: Vec<(f64, bool)>,
    /// Already rounded to 0.01 s, as scored.
    pub power: f64,
    pub over: f64,
    pub cleared: bool,
    pub score: i64,
}

const ARCADE_FINALE_SECS: f64 = 28.0;
const ARCADE_END_SECS: f64 = 40.0;
const ARCADE_LAST_BEAT_SECS: f64 = 39.2;

/// Port of the prototype `makeMatch`: streaks score 100 x the multiplier (up to x8), the 5 s
/// power-up doubles them, a close call costs one of 3 hearts, and a clear adds 2,000 + 500 a heart.
/// Beat and power-up times are rounded to 0.01 s before scoring, exactly as the wire carries
/// them, so a replay of the script reaches the same score.
pub fn generate_arcade_match(seed: u32, style: ArcadePlayStyle) -> ArcadeMatch {
    let (risk, step) = (style.risk(), style.step());
    let mut beats = Vec::new();
    let (mut t, mut n) = (3.8_f64, 0_u32);
    let (mut combo, mut hearts, mut score) = (0_u32, 3_i64, 0_i64);
    let mut last_miss = -9.0_f64;
    let mut over = ARCADE_END_SECS;
    let power = round2(13.0 + arcade_hash(seed, 900) * 6.0);
    while t < ARCADE_LAST_BEAT_SECS {
        let p = risk * if t > ARCADE_FINALE_SECS { 1.35 } else { 1.0 };
        if arcade_hash(seed, n) < p && t - last_miss > 2.5 && t > 6.0 {
            hearts -= 1;
            combo = 0;
            last_miss = t;
            beats.push((t, false));
            if hearts == 0 {
                over = t;
                break;
            }
            t += 1.3;
        } else {
            combo += 1;
            let tq = round2(t);
            let twice = if tq >= power && tq < power + 5.0 { 2 } else { 1 };
            score += 100 * i64::from((1 + combo / step).min(8)) * twice;
            beats.push((t, true));
            t += (0.95 - 0.35 * t / ARCADE_END_SECS)
                * (0.8 + 0.4 * arcade_hash(seed, n.wrapping_add(300)));
        }
        n += 1;
    }
    let cleared = hearts > 0;
    ArcadeMatch {
        seed,
        style,
        beats,
        power,
        over,
        cleared,
        score: score + if cleared { 2000 + 500 * hearts } else { 0 },
    }
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

impl ArcadeMatch {
    /// Seconds from the match start until the result screen ends.
    pub fn duration_ms(&self) -> i64 {
        if self.cleared {
            economy().arcade.match_secs * 1000
        } else {
            ((self.over + 5.0) * 1000.0).round() as i64
        }
    }

    pub fn script(&self, match_id: String, starts_at_ms: i64, best_before: i64) -> ArcadeMatchScript {
        ArcadeMatchScript {
            match_id,
            seed: self.seed,
            style: self.style,
            step: self.style.step(),
            power: self.power,
            beats: self
                .beats
                .iter()
                .map(|&(t, hit)| (round2(t), u8::from(hit)))
                .collect(),
            over: round2(self.over),
            cleared: self.cleared,
            score: self.score,
            starts_at_ms,
            best_before,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Fixture {
        seed: u32,
        style: ArcadePlayStyle,
        step: u32,
        power: f64,
        over: f64,
        cleared: bool,
        score: i64,
        beats: Vec<(f64, u8)>,
    }

    #[test]
    fn economy_numbers_load_from_the_shared_json() {
        let economy = economy();
        assert_eq!(economy.mint_asset_id, COIN_MINT_ASSET_ID);
        assert_eq!(economy.furniture_prices.len(), 20);
        assert_eq!(furniture_price("tile_accent"), 20);
        assert_eq!(furniture_price("wall_brick"), 100);
        assert_eq!(furniture_price("wall_garden"), 150);
        assert_eq!(furniture_price("prop_cafe"), 1800);
        assert_eq!(furniture_price("coding_desk"), 0);
        assert_eq!(TreatKind::Headpat.price(), 0);
        assert_eq!(TreatKind::MvpTrophy.price(), 3600);
        let gifts: Vec<_> = GiftKind::ALL.map(|gift| (gift.as_str(), gift.price())).into();
        assert_eq!(
            gifts,
            [
                ("headpat", 0),
                ("coffee", 50),
                ("snack", 60),
                ("honey_scone", 300),
                ("mana_parfait", 1200),
                ("mvp_trophy", 3600)
            ]
        );
        assert_eq!(pocket_money_coins(), 200);
    }

    #[test]
    fn arcade_hash_matches_the_prototype() {
        // Values printed by the JS prototype.
        assert_eq!(arcade_hash(0, 0), 0.780_198_086_984_455_6);
        assert_eq!(arcade_hash(12_345, 900), 0.586_694_120_429_456_2);
        assert_eq!(arcade_hash(2_147_483_000, 5), 0.763_165_205_018_594_9);
    }

    #[test]
    fn arcade_matches_replay_the_prototype_fixtures() {
        let fixtures: Vec<Fixture> =
            serde_json::from_str(include_str!("../tests/fixtures/arcade_matches.json")).unwrap();
        // Three prototype matches plus steady seeds 16400 and 16598, whose beats sat a rounding
        // step away from the power-up edge before scores used the wire times.
        assert_eq!(fixtures.len(), 5);
        for fixture in fixtures {
            let script =
                generate_arcade_match(fixture.seed, fixture.style).script("m".into(), 0, 0);
            assert_eq!(script.step, fixture.step);
            assert_eq!(script.power, fixture.power);
            assert_eq!(script.over, fixture.over);
            assert_eq!(script.cleared, fixture.cleared);
            assert_eq!(script.score, fixture.score);
            assert_eq!(script.beats, fixture.beats, "seed {}", fixture.seed);
        }
    }

    /// The web replay: combo resets on a miss, the multiplier is `min(8, 1 + combo / step)`, x2
    /// while `power <= t < power + 5` on the wire numbers, and a clear adds 2,000 + 500 a heart.
    fn replay_score(script: &ArcadeMatchScript) -> i64 {
        let (mut combo, mut hearts, mut score) = (0_u32, 3_i64, 0_i64);
        for &(t, hit) in &script.beats {
            if hit == 1 {
                combo += 1;
                let twice = if t >= script.power && t < script.power + 5.0 { 2 } else { 1 };
                score += 100 * i64::from((1 + combo / script.step).min(8)) * twice;
            } else {
                hearts -= 1;
                combo = 0;
            }
        }
        assert_eq!(script.cleared, hearts > 0, "seed {}", script.seed);
        score + if script.cleared { 2000 + 500 * hearts } else { 0 }
    }

    #[test]
    fn arcade_scripts_replay_to_their_own_score() {
        for style in [ArcadePlayStyle::Careful, ArcadePlayStyle::Steady, ArcadePlayStyle::Daring] {
            for seed in 16_000..16_000 + 4096_u32 {
                let script = generate_arcade_match(seed, style).script("m".into(), 0, 0);
                assert_eq!(replay_score(&script), script.score, "{style:?} seed {seed}");
            }
        }
    }

    #[test]
    fn arcade_clear_rates_follow_the_play_styles() {
        for (style, expected) in [
            (ArcadePlayStyle::Careful, 0.80),
            (ArcadePlayStyle::Steady, 0.59),
            (ArcadePlayStyle::Daring, 0.42),
        ] {
            let cleared = (0..2000_u32)
                .filter(|seed| generate_arcade_match(seed.wrapping_mul(7919), style).cleared)
                .count();
            let rate = cleared as f64 / 2000.0;
            assert!((rate - expected).abs() <= 0.06, "{style:?}: {rate}");
        }
    }

    #[test]
    fn arcade_match_durations_follow_the_timeline() {
        let cleared = generate_arcade_match(2024, ArcadePlayStyle::Daring);
        assert!(cleared.cleared);
        assert_eq!(cleared.over, 40.0);
        assert_eq!(cleared.duration_ms(), 45_000);
        let lost = generate_arcade_match(12_345, ArcadePlayStyle::Careful);
        assert!(!lost.cleared);
        assert_eq!(lost.duration_ms(), ((lost.over + 5.0) * 1000.0).round() as i64);
        assert_eq!(lost.beats.iter().filter(|(_, hit)| !hit).count(), 3);
    }

    #[test]
    fn play_styles_are_stable_and_cover_every_style() {
        assert_eq!(
            play_style_for_seat("seat-claude-lead"),
            play_style_for_seat("seat-claude-lead")
        );
        let styles: std::collections::HashSet<_> = (0..30)
            .map(|i| play_style_for_seat(&format!("seat-{i}")))
            .collect();
        assert_eq!(styles.len(), 3);
    }

    #[test]
    fn wire_shapes_match_the_typescript_contract() {
        let script = generate_arcade_match(2024, ArcadePlayStyle::Daring).script("m-1".into(), 5, 7);
        let outing = AgentOuting {
            outing_id: "o-1".into(),
            seat_id: "s-1".into(),
            kind: OutingKind::Arcade,
            object_id: "obj".into(),
            target_seat_id: None,
            gift: None,
            cost: 50,
            phase: OutingPhase::Started,
            started_at: DateTime::parse_from_rfc3339("2026-12-01T00:00:00Z").unwrap().to_utc(),
            ends_at_ms: 9,
            arcade_match: Some(script),
            spectators: vec![],
            new_best: false,
        };
        let value = serde_json::to_value(&outing).unwrap();
        assert_eq!(value["kind"], "arcade");
        assert_eq!(value["phase"], "started");
        assert_eq!(value["targetSeatId"], serde_json::Value::Null);
        assert_eq!(value["gift"], serde_json::Value::Null);
        assert_eq!(serde_json::to_value(GiftKind::HoneyScone).unwrap(), "honey_scone");
        assert_eq!(value["match"]["style"], "daring");
        assert_eq!(value["match"]["startsAtMs"], 5);
        assert_eq!(value["match"]["bestBefore"], 7);
        assert_eq!(value["match"]["beats"][0], serde_json::json!([3.8, 1]));
        let career = AgentCareer {
            seat_id: "s-1".into(),
            treats: TreatKind::ALL.into_iter().map(|kind| (kind, 0)).collect(),
            coins_minted: 0,
            arcade_best: None,
            last_treat_at: None,
        };
        let value = serde_json::to_value(&career).unwrap();
        assert_eq!(
            value["treats"],
            serde_json::json!({ "headpat": 0, "honey_scone": 0, "mana_parfait": 0, "mvp_trophy": 0 })
        );
    }
}
