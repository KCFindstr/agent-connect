//! Coin engine (docs/design/guild-coin-economy.md): counts minting per seat each second, keeps
//! the counts in memory between flushes, pays pocket money, handles treats and the tray, tracks
//! the campus presence lease and runs agent outings and arcade matches.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, MutexGuard};
use std::time::{Duration, Instant};

use acr_core::activity::ActivityKind;
use acr_core::coins::{
    economy, generate_arcade_match, play_style_for_seat, AgentOuting, CoinState, CollectMintResult,
    GiftKind, GiveTreatRequest, MintRate, MintShare, MintState, OutingKind, OutingPhase, TreatKind,
    TreatRecord, MINT_LEVEL,
};
use acr_core::domain::{AutonomyMode, SeatInstance, SeatLifecycleState, TownObject};
use acr_core::error::{CoreError, CoreResult};
use acr_core::ids::{DaemonEpoch, ObjectId, SeatId};
use acr_core::mailbox::NoticeDelivery;
use acr_core::policy::Principal;
use acr_core::sqlite::chat::{ChatContent, ChatEntry};
use acr_core::sqlite::SqliteStore;
use chrono::Utc;
use tokio::sync::{broadcast, mpsc};
use uuid::Uuid;

use crate::activity::record_and_broadcast_activity;
use crate::events::DaemonEvent;
use crate::runtime_manager::RuntimeManager;

/// A tick gap above this means the PC slept: credit one second only.
const MAX_TICK_GAP_MS: i64 = 5_000;
const OUTING_SCAN_EVERY_TICKS: u64 = 15;
/// Delay between a long turn ending and the outing it earns.
const LONG_TURN_OUTING_DELAY_MS: i64 = 5_000;
const COFFEE_ASSETS: &[&str] = &["prop_cafe", "prop_coffee_bar"];
const SNACK_ASSETS: &[&str] = &["prop_snack_bar", "prop_cafe"];
const ARCADE_ASSET: &str = "prop_arcade";
/// Relative odds of each outing; the arcade is a bit rarer. Gifts are the agents' own choice
/// (`world_give_gift`), so none is picked here.
const OUTING_WEIGHTS: [(OutingKind, u64); 3] = [
    (OutingKind::Coffee, 3),
    (OutingKind::Snack, 3),
    (OutingKind::Arcade, 2),
];

/// Activity titles; the web parses the details, so keep both stable.
pub(crate) const TREAT_GIVEN_TITLE: &str = "Treat given";
pub(crate) const ARCADE_RECORD_TITLE: &str = "Arcade record";

/// `Headpat`, or `<label> (+<coins> coins)` such as `Honey Scone (+300 coins)`.
pub(crate) fn treat_given_detail(treat: TreatKind, coins: i64) -> String {
    if coins > 0 {
        format!("{} (+{coins} coins)", treat.label())
    } else {
        treat.label().to_owned()
    }
}

/// `New best score: <score>`.
pub(crate) fn arcade_record_detail(score: i64) -> String {
    format!("New best score: {score}")
}

/// What the runtime tells the engine as it happens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CoinSignal {
    /// Work first: the seat's outing yields at once.
    TurnStarted { seat_id: SeatId },
    /// A lead turn genuinely completed. `turn_key` names it so a repeat pays nothing.
    TurnCompleted { seat_id: SeatId, turn_key: String },
}

/// Chat entries that are the agent's own output. Prompts, markers of automatic turns and peer
/// exchange cards are not.
fn is_agent_output(content: &ChatContent) -> bool {
    !matches!(
        content,
        ChatContent::User { .. }
            | ChatContent::ScheduledWake { .. }
            | ChatContent::QuotaResume {}
            | ChatContent::AgentExchange { .. }
    )
}

/// The lead's prompt to a subagent, shown on the subagent's thread: not the subagent's output.
fn is_child_prompt(entry: &ChatEntry) -> bool {
    entry.id.starts_with(crate::chat::CHILD_PROMPT_ID_PREFIX)
}

/// What the runtime knows about one seat each tick.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SeatActivity {
    pub seat_id: SeatId,
    /// The lead's turn is running and not waiting for its own approval or answer.
    pub turn_running: bool,
    /// Running, waiting for an approval, or dispatching a turn.
    pub busy: bool,
    /// Running subagents not waiting for their own approval.
    pub running_children: Vec<String>,
}

/// Milliseconds of minting to credit for the time since the previous tick.
fn credited_ms(previous_ms: Option<i64>, now_ms: i64) -> i64 {
    match previous_ms.map(|previous| now_ms - previous) {
        None => 0,
        Some(gap) if gap <= 0 => 0,
        Some(gap) if gap > MAX_TICK_GAP_MS => 1_000,
        Some(gap) => gap,
    }
}

/// Last output per seat and per subagent, in epoch ms.
#[derive(Debug, Default)]
struct OutputClock {
    seats: HashMap<SeatId, i64>,
    children: HashMap<(SeatId, String), i64>,
}

impl OutputClock {
    fn is_fresh(last_ms: Option<i64>, now_ms: i64) -> bool {
        last_ms.is_some_and(|last| now_ms - last <= economy().mint_idle_cutoff_secs * 1000)
    }

    /// Coins per second for a seat: its running turn plus each running subagent, each only
    /// while it produced output within the cutoff.
    fn seat_rate(&self, activity: &SeatActivity, now_ms: i64) -> i64 {
        let lead = activity.turn_running
            && Self::is_fresh(self.seats.get(&activity.seat_id).copied(), now_ms);
        let children = activity
            .running_children
            .iter()
            .filter(|child| {
                let key = (activity.seat_id.clone(), (*child).clone());
                Self::is_fresh(self.children.get(&key).copied(), now_ms)
            })
            .count() as i64;
        (i64::from(lead) + children) * economy().mint_coins_per_second
    }
}

#[derive(Debug)]
struct EngineState {
    /// Bumps on every coin change; snapshots and events carry it.
    revision: u64,
    started_ms: i64,
    last_tick_ms: Option<i64>,
    last_flush: Instant,
    ticks: u64,
    clock: OutputClock,
    /// Minting not yet a whole coin, in milli-coins.
    partial: HashMap<SeatId, i64>,
    /// Whole coins not yet saved. A flush subtracts only what it wrote, after the write.
    unflushed: HashMap<SeatId, i64>,
    rate: i64,
    minting_agents: i64,
    /// Coins per second by minting seat, as of the last tick.
    seat_rates: BTreeMap<SeatId, i64>,
    busy: HashSet<SeatId>,
    turn_started_ms: HashMap<SeatId, i64>,
    last_turn_end_ms: HashMap<SeatId, i64>,
    /// Last completed lead turn per seat, so a repeated completion pays nothing.
    last_completed_turn: HashMap<SeatId, String>,
    last_outing_ms: HashMap<SeatId, i64>,
    /// Outings earned by long turns; each stays until it is evaluated on its own.
    long_turn_due_ms: HashMap<SeatId, i64>,
    /// Presence lease end per client.
    presence: HashMap<String, i64>,
    outings: HashMap<String, AgentOuting>,
    dirty: bool,
}

impl EngineState {
    fn new(now_ms: i64) -> Self {
        Self {
            revision: 1,
            started_ms: now_ms,
            last_tick_ms: None,
            last_flush: Instant::now(),
            ticks: 0,
            clock: OutputClock::default(),
            partial: HashMap::new(),
            unflushed: HashMap::new(),
            rate: 0,
            minting_agents: 0,
            seat_rates: BTreeMap::new(),
            busy: HashSet::new(),
            turn_started_ms: HashMap::new(),
            last_turn_end_ms: HashMap::new(),
            last_completed_turn: HashMap::new(),
            last_outing_ms: HashMap::new(),
            long_turn_due_ms: HashMap::new(),
            presence: HashMap::new(),
            outings: HashMap::new(),
            dirty: false,
        }
    }

    fn changed(&mut self) {
        self.revision += 1;
        self.dirty = true;
    }

    /// Notes a turn start. `false` when the seat was already known to be busy.
    fn note_turn_started(&mut self, seat_id: &str, now_ms: i64) -> bool {
        if !self.busy.insert(seat_id.to_owned()) {
            return false;
        }
        self.turn_started_ms.insert(seat_id.to_owned(), now_ms);
        self.clock.seats.insert(seat_id.to_owned(), now_ms);
        true
    }

    /// Credits the time since the previous tick at the rates seen now. Returns seats whose turn
    /// just started.
    fn tick(&mut self, activities: &[SeatActivity], now_ms: i64) -> Vec<SeatId> {
        let credited = credited_ms(self.last_tick_ms, now_ms);
        self.last_tick_ms = Some(now_ms);
        self.ticks += 1;
        let mut started = Vec::new();
        let mut busy_now = HashSet::new();
        for activity in activities {
            if activity.busy {
                if self.note_turn_started(&activity.seat_id, now_ms) {
                    started.push(activity.seat_id.clone());
                }
                busy_now.insert(activity.seat_id.clone());
            }
            for child in &activity.running_children {
                self.clock
                    .children
                    .entry((activity.seat_id.clone(), child.clone()))
                    .or_insert(now_ms);
            }
        }
        self.busy = busy_now;
        let (mut rate, mut minting_agents, mut accrued) = (0, 0, false);
        let mut seat_rates = BTreeMap::new();
        for activity in activities {
            let seat_rate = self.clock.seat_rate(activity, now_ms);
            if seat_rate == 0 {
                continue;
            }
            rate += seat_rate;
            minting_agents += 1;
            *seat_rates.entry(activity.seat_id.clone()).or_insert(0) += seat_rate;
            let partial = self.partial.entry(activity.seat_id.clone()).or_insert(0);
            *partial += seat_rate * credited;
            let coins = *partial / 1000;
            if coins > 0 {
                *partial %= 1000;
                *self.unflushed.entry(activity.seat_id.clone()).or_insert(0) += coins;
                accrued = true;
            }
        }
        // New whole coins change the snapshot even when nothing is published yet, so the
        // revision moves on and an older snapshot never shares it.
        if accrued {
            self.revision += 1;
        }
        // The totals follow from the per-seat rates, so the map alone tells whether they moved.
        if seat_rates != self.seat_rates {
            self.rate = rate;
            self.minting_agents = minting_agents;
            self.seat_rates = seat_rates;
            self.changed();
        }
        started
    }

    /// Refreshes the output clock of the worker that wrote `entry`, if it is agent output. The
    /// lead writes to its own thread or, for Project Talk, to the `pod:` thread.
    fn note_output(&mut self, entry: &ChatEntry, now_ms: i64) {
        if !is_agent_output(&entry.content) || is_child_prompt(entry) {
            return;
        }
        if entry.thread_key == entry.seat_id || entry.thread_key.starts_with("pod:") {
            self.clock.seats.insert(entry.seat_id.clone(), now_ms);
            return;
        }
        let child = entry
            .thread_key
            .strip_prefix("child:")
            .and_then(|rest| rest.strip_prefix(entry.seat_id.as_str()))
            .and_then(|rest| rest.strip_prefix(':'));
        if let Some(child) = child {
            self.clock
                .children
                .insert((entry.seat_id.clone(), child.to_owned()), now_ms);
        }
    }

    /// `false` when this lead turn was already counted.
    fn note_turn_completed(&mut self, seat_id: &str, turn_key: String) -> bool {
        if self.last_completed_turn.get(seat_id) == Some(&turn_key) {
            return false;
        }
        self.last_completed_turn.insert(seat_id.to_owned(), turn_key);
        true
    }

    /// Takes `seat_id` off every outing it watches. Returns the outings to re-broadcast.
    fn stop_watching(&mut self, seat_id: &str) -> Vec<AgentOuting> {
        self.outings
            .values_mut()
            .filter_map(|outing| {
                let before = outing.spectators.len();
                outing.spectators.retain(|spectator| spectator != seat_id);
                (outing.spectators.len() != before).then(|| outing.clone())
            })
            .collect()
    }

    fn presence_active(&mut self, now_ms: i64) -> bool {
        self.presence.retain(|_, until| *until > now_ms);
        !self.presence.is_empty()
    }

    fn engaged_seats(&self) -> HashSet<SeatId> {
        self.outings
            .values()
            .flat_map(|outing| {
                std::iter::once(outing.seat_id.clone()).chain(outing.spectators.iter().cloned())
            })
            .collect()
    }
}

pub struct CoinEngine {
    store: SqliteStore,
    runtime: Arc<RuntimeManager>,
    events_tx: broadcast::Sender<DaemonEvent>,
    state: StdMutex<EngineState>,
    /// Held across a flush's write and its subtraction, and across a snapshot's reads, so a
    /// snapshot never counts coins both in the tray and in memory.
    flush_lock: tokio::sync::Mutex<()>,
    signals_rx: StdMutex<Option<mpsc::UnboundedReceiver<CoinSignal>>>,
    auto_outings: AtomicBool,
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

fn random_u64() -> u64 {
    Uuid::new_v4().as_u64_pair().0
}

fn pick<T: Clone>(items: &[T]) -> Option<T> {
    (!items.is_empty()).then(|| items[(random_u64() % items.len() as u64) as usize].clone())
}

/// What became of one outing attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutingAttempt {
    Started,
    /// Nothing to do for a concrete reason (no window open, not idle, nothing affordable).
    Dropped,
    /// The store could not be read; try again later.
    Retry,
}

/// A planned outing before its purse is charged.
struct OutingPlan {
    kind: OutingKind,
    object: TownObject,
}

impl CoinEngine {
    pub(crate) fn new(
        store: SqliteStore,
        runtime: Arc<RuntimeManager>,
        events_tx: broadcast::Sender<DaemonEvent>,
    ) -> Arc<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        runtime.set_coin_signal_listener(tx);
        Arc::new(Self {
            store,
            runtime,
            events_tx,
            state: StdMutex::new(EngineState::new(now_ms())),
            flush_lock: tokio::sync::Mutex::new(()),
            signals_rx: StdMutex::new(Some(rx)),
            auto_outings: AtomicBool::new(true),
        })
    }

    /// Synchronizes `world.autoOutings` live. Prices, earning rates and cooldowns are game balance:
    /// they come from `coinEconomy.json` only and are never settings.
    pub fn sync_settings(&self, settings: &acr_core::settings::GuildSettings) {
        self.auto_outings.store(
            settings.effective_bool("world.autoOutings", None),
            Ordering::Relaxed,
        );
    }

    fn lock(&self) -> MutexGuard<'_, EngineState> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn epoch(&self) -> DaemonEpoch {
        self.store.daemon_epoch()
    }

    pub(crate) fn mark_dirty(&self) {
        self.lock().changed();
    }

    /// Runs the 1 s ticker until shutdown, then saves what is still in memory.
    pub(crate) fn spawn(
        self: &Arc<Self>,
        mut shutdown_rx: broadcast::Receiver<()>,
    ) -> tokio::task::JoinHandle<()> {
        let engine = Arc::clone(self);
        let mut signals_rx = self
            .signals_rx
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        let mut events_rx = self.events_tx.subscribe();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = interval.tick() => engine.tick().await,
                    Some(signal) = async {
                        match signals_rx.as_mut() {
                            Some(rx) => rx.recv().await,
                            None => std::future::pending().await,
                        }
                    } => match signal {
                        CoinSignal::TurnStarted { seat_id } => engine.on_turn_started(&seat_id).await,
                        CoinSignal::TurnCompleted { seat_id, turn_key } => {
                            engine.on_turn_completed(&seat_id, turn_key).await;
                        }
                    },
                    event = events_rx.recv() => match event {
                        Ok(event) => engine.observe(&event),
                        Err(broadcast::error::RecvError::Lagged(_)) => {}
                        Err(broadcast::error::RecvError::Closed) => break,
                    },
                    _ = shutdown_rx.recv() => break,
                }
            }
            if let Err(error) = engine.flush_now().await {
                tracing::warn!(%error, "could not save minted coins at shutdown");
            }
        })
    }

    /// Notes agent output and campus changes from the daemon event stream. Output refreshes
    /// only the worker that produced it: the lead thread or one subagent's thread.
    fn observe(&self, event: &DaemonEvent) {
        match event {
            DaemonEvent::ChatUpsert { entries, .. } => {
                let now = now_ms();
                let mut state = self.lock();
                for entry in entries {
                    state.note_output(entry, now);
                }
            }
            DaemonEvent::CampusUpdated { .. } => self.mark_dirty(),
            _ => {}
        }
    }

    async fn tick(self: &Arc<Self>) {
        let activities = self.runtime.coin_activity().await;
        let now = now_ms();
        let (started, flush_due, scan_due, due_outings, mut long_turn_seats) = {
            let mut state = self.lock();
            let started = state.tick(&activities, now);
            let flush_due = !state.unflushed.is_empty()
                && state.last_flush.elapsed() >= Duration::from_secs(economy().mint_flush_secs);
            let scan_due = state.ticks % OUTING_SCAN_EVERY_TICKS == 0;
            let due_outings: Vec<AgentOuting> = state
                .outings
                .values()
                .filter(|outing| outing.ends_at_ms <= now)
                .cloned()
                .collect();
            let long_turn_seats: Vec<(SeatId, i64)> = state
                .long_turn_due_ms
                .iter()
                .filter(|(_, due)| **due <= now)
                .map(|(seat, due)| (seat.clone(), *due))
                .collect();
            (started, flush_due, scan_due, due_outings, long_turn_seats)
        };
        for seat_id in started {
            self.yield_to_work(&seat_id).await;
        }
        for outing in due_outings {
            self.finish_outing(outing).await;
        }
        if flush_due {
            if let Err(error) = self.flush().await {
                tracing::warn!(%error, "could not save minted coins");
            }
        }
        if long_turn_seats.is_empty() {
            if scan_due {
                self.try_outing(None).await;
            }
        } else {
            long_turn_seats.sort_by_key(|(_, due)| *due);
            for (seat_id, _) in long_turn_seats {
                if self.try_outing(Some(&seat_id)).await != OutingAttempt::Retry {
                    self.lock().long_turn_due_ms.remove(&seat_id);
                }
            }
        }
        let dirty = std::mem::take(&mut self.lock().dirty);
        if dirty {
            self.publish_state().await;
        }
    }

    async fn publish_state(&self) {
        match self.state().await {
            Ok(state) => {
                let _ = self.events_tx.send(DaemonEvent::CoinsUpdated {
                    daemon_epoch: self.epoch(),
                    state,
                });
            }
            Err(error) => tracing::warn!(%error, "could not read coin state"),
        }
    }

    /// Saves in-memory minting to the tray. The save runs in a daemon-owned task, so a caller
    /// that goes away mid-flush cannot cancel it halfway.
    pub(crate) async fn flush(self: &Arc<Self>) -> CoreResult<()> {
        let engine = Arc::clone(self);
        tokio::spawn(async move { engine.flush_now().await })
            .await
            .map_err(|error| CoreError::Storage(format!("saving minted coins stopped: {error}")))?
    }

    /// The flush itself: coins leave memory only once the tray write has committed.
    async fn flush_now(&self) -> CoreResult<()> {
        let _guard = self.flush_lock.lock().await;
        let minted: Vec<(SeatId, i64)> = {
            let mut state = self.lock();
            state.last_flush = Instant::now();
            state
                .unflushed
                .iter()
                .filter(|(_, coins)| **coins > 0)
                .map(|(seat, coins)| (seat.clone(), *coins))
                .collect()
        };
        if minted.is_empty() {
            return Ok(());
        }
        self.store.flush_minted_coins(&minted, Utc::now()).await?;
        let mut state = self.lock();
        for (seat, coins) in &minted {
            if let Some(left) = state.unflushed.get_mut(seat) {
                *left -= coins;
                if *left <= 0 {
                    state.unflushed.remove(seat);
                }
            }
        }
        state.changed();
        Ok(())
    }

    /// A turn started: the seat stops playing or watching at once.
    async fn on_turn_started(&self, seat_id: &str) {
        self.lock().note_turn_started(seat_id, now_ms());
        self.yield_to_work(seat_id).await;
    }

    async fn on_turn_completed(self: &Arc<Self>, seat_id: &str, turn_key: String) {
        let now = now_ms();
        if !self.lock().note_turn_completed(seat_id, turn_key) {
            return;
        }
        if let Err(error) = self.flush().await {
            tracing::warn!(%error, "could not save minted coins");
        }
        match self.store.pay_pocket_money(seat_id, Utc::now()).await {
            Ok(Some(_)) => self.mark_dirty(),
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, seat_id, "could not pay pocket money"),
        }
        let mut state = self.lock();
        if let Some(started) = state.turn_started_ms.remove(seat_id) {
            if now - started > economy().outings.long_turn_secs * 1000 {
                state
                    .long_turn_due_ms
                    .insert(seat_id.to_owned(), now + LONG_TURN_OUTING_DELAY_MS);
            }
        }
        state.last_turn_end_ms.insert(seat_id.to_owned(), now);
    }

    /// The full coin snapshot: persisted ledgers plus live minting and outings. The revision is
    /// read first, so the data is never older than the revision it carries, and the read is
    /// retried when the revision moved meanwhile, so two different snapshots rarely share one.
    pub async fn state(&self) -> CoreResult<CoinState> {
        let mut attempts = 0;
        let (revision, ledgers, unflushed, rate, minting_agents, seat_rates, mut outings) = loop {
            attempts += 1;
            let revision = self.lock().revision;
            let _flush = self.flush_lock.lock().await;
            let ledgers = self.store.load_coin_ledgers().await?;
            let state = self.lock();
            if state.revision != revision && attempts < 3 {
                continue;
            }
            break (
                revision,
                ledgers,
                state.unflushed.clone(),
                state.rate,
                state.minting_agents,
                state.seat_rates.clone(),
                state.outings.values().cloned().collect::<Vec<_>>(),
            );
        };
        outings.sort_by(|a, b| a.started_at.cmp(&b.started_at));
        let mut pending: HashMap<SeatId, i64> = ledgers
            .tray
            .iter()
            .map(|(seat, pending, _)| (seat.clone(), *pending))
            .collect();
        for (seat, coins) in &unflushed {
            *pending.entry(seat.clone()).or_insert(0) += coins;
        }
        let mut shares: Vec<MintShare> = pending
            .into_iter()
            .filter(|(_, coins)| *coins > 0)
            .map(|(seat_id, coins)| MintShare { seat_id, coins })
            .collect();
        shares.sort_by(|a, b| b.coins.cmp(&a.coins).then(a.seat_id.cmp(&b.seat_id)));
        let mut rates: Vec<MintRate> = seat_rates
            .into_iter()
            .map(|(seat_id, per_sec)| MintRate { seat_id, per_sec })
            .collect();
        rates.sort_by(|a, b| b.per_sec.cmp(&a.per_sec).then(a.seat_id.cmp(&b.seat_id)));
        let mut careers = ledgers.careers;
        for career in &mut careers {
            career.coins_minted += unflushed.get(&career.seat_id).copied().unwrap_or(0);
        }
        Ok(CoinState {
            revision,
            balance: ledgers.balance,
            mint: MintState {
                pending: shares.iter().map(|share| share.coins).sum(),
                rate_per_sec: rate,
                minting_agents,
                as_of_ms: now_ms(),
                shares,
                rates,
                object_id: ledgers.mint_object_id,
                level: MINT_LEVEL,
            },
            furniture: ledgers.furniture,
            purses: ledgers.purses,
            careers,
            arcade_boards: ledgers.arcade_boards,
            outings,
        })
    }

    pub async fn collect(self: &Arc<Self>, principal: &Principal) -> CoreResult<CollectMintResult> {
        self.flush().await?;
        let (collected, shares) = self
            .store
            .collect_mint_tray_authorized(principal, Utc::now())
            .await?;
        self.mark_dirty();
        Ok(CollectMintResult {
            collected,
            shares,
            state: self.state().await?,
        })
    }

    pub async fn give_treat(
        &self,
        principal: &Principal,
        request: GiveTreatRequest,
    ) -> CoreResult<TreatRecord> {
        let (record, notice) = self
            .store
            .give_treat_with_notice_authorized(principal, &request, Utc::now())
            .await?;
        self.mark_dirty();
        self.announce_notice(notice);
        let _ = self.events_tx.send(DaemonEvent::TreatGiven {
            daemon_epoch: self.epoch(),
            treat: record.clone(),
        });
        record_and_broadcast_activity(
            &self.store,
            &self.events_tx,
            ActivityKind::TreatGiven,
            None,
            Some(&record.seat_id),
            TREAT_GIVEN_TITLE,
            Some(treat_given_detail(record.treat, record.coins)),
        )
        .await;
        Ok(record)
    }

    pub async fn undo_treat(&self, principal: &Principal, treat_id: &str) -> CoreResult<CoinState> {
        let (_, retraction) = self
            .store
            .undo_treat_with_retraction_authorized(principal, treat_id, Utc::now())
            .await?;
        self.mark_dirty();
        for project_id in retraction.project_ids {
            let _ = self
                .events_tx
                .send(DaemonEvent::WhiteboardUpdated { project_id });
        }
        self.state().await
    }

    /// Tells clients a notice reached a Whiteboard. Notices never wake or steer an agent, so this
    /// is the only signal they send.
    fn announce_notice(&self, notice: Option<NoticeDelivery>) {
        if let Some(post) = notice.and_then(|notice| notice.post) {
            let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                project_id: post.project_id,
            });
        }
    }

    /// One agent gives another a gift. It is paid for and delivered at once; the walk to the
    /// teammate's desk is only for show. Returns the coins left in the giver's purse.
    pub(crate) async fn give_gift(
        &self,
        giver: &SeatInstance,
        teammate: &SeatInstance,
        gift: GiftKind,
        note: Option<&str>,
    ) -> CoreResult<i64> {
        let given = self
            .store
            .give_peer_gift(&giver.seat_id, &teammate.seat_id, gift, note, Utc::now())
            .await?;
        self.mark_dirty();
        self.announce_notice(Some(given.notice));
        self.walk_gift_over(giver, teammate, gift, given.gift_id).await;
        Ok(given.coins_left)
    }

    /// Shows a gift being carried over, while a guildhouse window is open and the giver is not
    /// already out.
    async fn walk_gift_over(
        &self,
        giver: &SeatInstance,
        teammate: &SeatInstance,
        gift: GiftKind,
        outing_id: String,
    ) {
        let Some(desk) = teammate.seat_object_id.clone() else {
            return;
        };
        let assets = match gift {
            GiftKind::Coffee => COFFEE_ASSETS,
            GiftKind::Snack => SNACK_ASSETS,
            _ => &[],
        };
        let counters: Vec<ObjectId> = match self.store.list_objects().await {
            Ok(objects) => objects
                .into_iter()
                .filter(|object| assets.contains(&object.asset_id.as_str()))
                .map(|object| object.id)
                .collect(),
            Err(_) => return,
        };
        let numbers = &economy().outings;
        let started_at = Utc::now();
        let now_ms = started_at.timestamp_millis();
        let outing = AgentOuting {
            outing_id: outing_id.clone(),
            seat_id: giver.seat_id.clone(),
            kind: OutingKind::Gift,
            object_id: pick(&counters).unwrap_or(desk),
            target_seat_id: Some(teammate.seat_id.clone()),
            gift: Some(gift),
            cost: gift.price(),
            phase: OutingPhase::Started,
            started_at,
            ends_at_ms: now_ms + (2 * numbers.walk_allowance_secs + numbers.coffee_secs) * 1000,
            arcade_match: None,
            spectators: Vec::new(),
            new_best: false,
        };
        {
            let mut state = self.lock();
            if !state.presence_active(now_ms) || state.engaged_seats().contains(&giver.seat_id) {
                return;
            }
            state.last_outing_ms.insert(giver.seat_id.clone(), now_ms);
            state.outings.insert(outing_id, outing.clone());
        }
        self.emit_outing(outing).await;
    }

    pub async fn list_treats(&self, seat_id: &str, limit: Option<u32>) -> CoreResult<Vec<TreatRecord>> {
        self.store
            .list_treats(seat_id, limit.unwrap_or(50), Utc::now())
            .await
    }

    /// Visible guildhouse views renew a lease; outings only run while one is active.
    pub fn set_presence(&self, client: &str, visible: bool) {
        let mut state = self.lock();
        if visible {
            let until = now_ms() + economy().outings.presence_lease_secs * 1000;
            state.presence.insert(client.to_owned(), until);
        } else {
            state.presence.remove(client);
        }
    }

    async fn emit_outing(&self, outing: AgentOuting) {
        let _ = self.events_tx.send(DaemonEvent::AgentOuting {
            daemon_epoch: self.epoch(),
            outing,
        });
        self.mark_dirty();
    }

    /// Work first: a player's outing is cancelled (an arcade match refunded, once), and a
    /// spectator leaves the matches it watches, which play on.
    async fn yield_to_work(&self, seat_id: &str) {
        self.cancel_outing_of(seat_id).await;
        let watched = self.lock().stop_watching(seat_id);
        for outing in watched {
            self.emit_outing(outing).await;
        }
    }

    /// Cancels the seat's own outing. Removing it from the map first makes the refund happen
    /// exactly once however many signals arrive.
    async fn cancel_outing_of(&self, seat_id: &str) {
        let outing = {
            let mut state = self.lock();
            let id = state
                .outings
                .iter()
                .find(|(_, outing)| outing.seat_id == seat_id)
                .map(|(id, _)| id.clone());
            id.and_then(|id| state.outings.remove(&id))
        };
        let Some(mut outing) = outing else {
            return;
        };
        if outing.kind == OutingKind::Arcade {
            if let Err(error) = self
                .store
                .refund_purse(&outing.seat_id, outing.cost, &outing.outing_id, Utc::now())
                .await
            {
                tracing::warn!(%error, "could not refund a cancelled arcade match");
            }
        }
        outing.phase = OutingPhase::Cancelled;
        self.emit_outing(outing).await;
    }

    async fn finish_outing(&self, mut outing: AgentOuting) {
        if self.lock().outings.remove(&outing.outing_id).is_none() {
            return;
        }
        if let Some(script) = &outing.arcade_match {
            // The score, the record check and its notice commit together; events follow the commit.
            outing.new_best = match self
                .store
                .record_arcade_match(
                    &outing.object_id,
                    &outing.seat_id,
                    &outing.outing_id,
                    script.score,
                    script.style,
                    script.cleared,
                    Utc::now(),
                )
                .await
            {
                Ok(record) => {
                    self.announce_notice(record.notice);
                    record.new_best
                }
                Err(error) => {
                    tracing::warn!(%error, "could not record an arcade score");
                    false
                }
            };
            if outing.new_best {
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::ArcadeRecord,
                    None,
                    Some(&outing.seat_id),
                    ARCADE_RECORD_TITLE,
                    Some(arcade_record_detail(script.score)),
                )
                .await;
            }
        }
        outing.phase = OutingPhase::Finished;
        self.emit_outing(outing).await;
    }

    /// Tries one outing: for `due` right after its long turn, otherwise for a random agent idle
    /// for the cooldown.
    async fn try_outing(&self, due: Option<&SeatId>) -> OutingAttempt {
        if !self.auto_outings.load(Ordering::Relaxed) {
            return OutingAttempt::Dropped;
        }
        let now = now_ms();
        if !self.lock().presence_active(now) {
            return OutingAttempt::Dropped;
        }
        let (Ok(all_seats), Ok(objects), Ok(queued), Ok(ledgers)) = (
            self.store.list_seats().await,
            self.store.list_objects().await,
            self.store.seats_with_queued_operations().await,
            self.store.load_coin_ledgers().await,
        ) else {
            return OutingAttempt::Retry;
        };
        let busy: HashSet<SeatId> = self
            .runtime
            .coin_activity()
            .await
            .into_iter()
            .filter(|activity| activity.busy)
            .map(|activity| activity.seat_id)
            .collect();
        let purses: HashMap<&str, i64> = ledgers
            .purses
            .iter()
            .map(|purse| (purse.seat_id.as_str(), purse.coins))
            .collect();
        let (engaged, candidates, arcades_in_use) = {
            let state = self.lock();
            let engaged = state.engaged_seats();
            let cooldown = economy().outings.idle_cooldown_secs * 1000;
            let candidates: Vec<SeatInstance> = all_seats
                .iter()
                .filter(|seat| match due {
                    Some(due) => seat.seat_id == *due,
                    None => {
                        let since = [
                            Some(state.started_ms),
                            state.last_outing_ms.get(&seat.seat_id).copied(),
                            state.last_turn_end_ms.get(&seat.seat_id).copied(),
                        ]
                        .into_iter()
                        .flatten()
                        .max()
                        .unwrap_or(now);
                        now - since >= cooldown
                    }
                })
                .cloned()
                .collect();
            let arcades_in_use: HashSet<String> = state
                .outings
                .values()
                .filter(|outing| outing.kind == OutingKind::Arcade)
                .map(|outing| outing.object_id.clone())
                .collect();
            (engaged, candidates, arcades_in_use)
        };
        let idle = |seat: &SeatInstance| {
            seat.autonomy_mode == AutonomyMode::Living
                && seat.lifecycle_state != SeatLifecycleState::Retired
                && !seat.user_paused
                && !seat.user_asleep
                && !busy.contains(&seat.seat_id)
                && !queued.contains(&seat.seat_id)
                && !engaged.contains(&seat.seat_id)
        };
        let candidates: Vec<&SeatInstance> = candidates.iter().filter(|seat| idle(seat)).collect();
        let Some(seat) = pick(&candidates) else {
            return OutingAttempt::Dropped;
        };
        let purse = purses.get(seat.seat_id.as_str()).copied().unwrap_or(0);
        let Some(plan) = plan_outing(purse, &objects, &arcades_in_use) else {
            return OutingAttempt::Dropped;
        };
        // Watchers come from the player's own project only.
        let spectators: Vec<SeatId> = all_seats
            .iter()
            .filter(|other| {
                other.seat_id != seat.seat_id && other.project_id == seat.project_id && idle(other)
            })
            .map(|other| other.seat_id.clone())
            .collect();
        self.start_outing(seat, plan, spectators).await
    }

    async fn start_outing(
        &self,
        seat: &SeatInstance,
        plan: OutingPlan,
        mut watchers: Vec<SeatId>,
    ) -> OutingAttempt {
        let outing_id = format!("outing-{}", Uuid::new_v4().simple());
        let cost = plan.kind.cost();
        let now = Utc::now();
        match self
            .store
            .spend_purse(&seat.seat_id, cost, &outing_id, now)
            .await
        {
            Ok(true) => {}
            Ok(false) => return OutingAttempt::Dropped,
            Err(error) => {
                tracing::warn!(%error, "could not pay for an outing");
                return OutingAttempt::Dropped;
            }
        }
        let numbers = &economy().outings;
        let walk_ms = numbers.walk_allowance_secs * 1000;
        let now_ms = now.timestamp_millis();
        let mut spectators = Vec::new();
        let (ends_at_ms, arcade_match) = match plan.kind {
            OutingKind::Arcade => {
                let seed = (random_u64() as u32) & 0x7fff_ffff;
                let generated = generate_arcade_match(seed, play_style_for_seat(&seat.seat_id));
                let best_before = self.store.arcade_best(&plan.object.id).await.unwrap_or(0);
                let starts_at_ms = now_ms + walk_ms;
                while spectators.len() < numbers.max_spectators && !watchers.is_empty() {
                    let index = (random_u64() % watchers.len() as u64) as usize;
                    spectators.push(watchers.swap_remove(index));
                }
                let script = generated.script(
                    format!("match-{}", Uuid::new_v4().simple()),
                    starts_at_ms,
                    best_before,
                );
                (starts_at_ms + generated.duration_ms(), Some(script))
            }
            _ => (now_ms + walk_ms + numbers.coffee_secs * 1000, None),
        };
        let outing = AgentOuting {
            outing_id: outing_id.clone(),
            seat_id: seat.seat_id.clone(),
            kind: plan.kind,
            object_id: plan.object.id,
            target_seat_id: None,
            gift: None,
            cost,
            phase: OutingPhase::Started,
            started_at: now,
            ends_at_ms,
            arcade_match,
            spectators,
            new_best: false,
        };
        {
            let mut state = self.lock();
            state.last_outing_ms.insert(seat.seat_id.clone(), now_ms);
            state.outings.insert(outing_id, outing.clone());
        }
        self.emit_outing(outing).await;
        OutingAttempt::Started
    }
}

/// Picks an outing the agent can afford and the room can host, weighted by `OUTING_WEIGHTS`.
fn plan_outing(
    purse: i64,
    objects: &[TownObject],
    arcades_in_use: &HashSet<String>,
) -> Option<OutingPlan> {
    let of = |assets: &[&str]| -> Vec<TownObject> {
        objects
            .iter()
            .filter(|object| assets.contains(&object.asset_id.as_str()))
            .cloned()
            .collect()
    };
    let options: Vec<(OutingKind, u64, Vec<TownObject>)> = OUTING_WEIGHTS
        .into_iter()
        .filter(|(kind, _)| kind.cost() <= purse)
        .map(|(kind, weight)| {
            let places = match kind {
                OutingKind::Coffee => of(COFFEE_ASSETS),
                OutingKind::Snack => of(SNACK_ASSETS),
                OutingKind::Gift => Vec::new(),
                OutingKind::Arcade => of(&[ARCADE_ASSET])
                    .into_iter()
                    .filter(|object| !arcades_in_use.contains(&object.id))
                    .collect(),
            };
            (kind, weight, places)
        })
        .filter(|(_, _, places)| !places.is_empty())
        .collect();
    let total: u64 = options.iter().map(|(_, weight, _)| weight).sum();
    if total == 0 {
        return None;
    }
    let mut roll = random_u64() % total;
    let (kind, _, places) = options.into_iter().find(|(_, weight, _)| {
        let hit = roll < *weight;
        roll = roll.saturating_sub(*weight);
        hit
    })?;
    Some(OutingPlan {
        kind,
        object: pick(&places)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn activity(seat: &str, turn_running: bool, children: &[&str]) -> SeatActivity {
        SeatActivity {
            seat_id: seat.into(),
            turn_running,
            busy: turn_running,
            running_children: children.iter().map(|child| (*child).to_owned()).collect(),
        }
    }

    #[test]
    fn tick_gaps_over_five_seconds_credit_one_second() {
        assert_eq!(credited_ms(None, 10_000), 0);
        assert_eq!(credited_ms(Some(9_000), 10_000), 1_000);
        assert_eq!(credited_ms(Some(5_000), 10_000), 5_000);
        assert_eq!(credited_ms(Some(1_000), 3_601_000), 1_000);
        assert_eq!(credited_ms(Some(11_000), 10_000), 0);
    }

    #[test]
    fn running_turns_and_subagents_mint_while_they_produce_output() {
        let mut state = EngineState::new(0);
        let seats = [activity("a", true, &["c1", "c2"]), activity("b", false, &[])];
        assert_eq!(state.tick(&seats, 0), ["a"]);
        for second in 1..=10 {
            state.tick(&seats, second * 1000);
        }
        assert_eq!((state.rate, state.minting_agents), (3, 1));
        assert_eq!(state.seat_rates, BTreeMap::from([("a".to_owned(), 3)]));
        assert_eq!(state.unflushed.get("a"), Some(&30));
        assert_eq!(state.unflushed.get("b"), None);

        // Ten minutes without output: the lead stops, a child that keeps talking goes on.
        state
            .clock
            .children
            .insert(("a".into(), "c2".into()), 600_000);
        state.tick(&seats, 610_001);
        assert_eq!(state.rate, 1);
        assert_eq!(state.seat_rates, BTreeMap::from([("a".to_owned(), 1)]));
        // The PC slept for an hour: only one second is credited.
        state.clock.children.insert(("a".into(), "c2".into()), 4_210_000);
        let before = state.unflushed["a"];
        state.tick(&seats, 4_210_001);
        assert_eq!(state.unflushed["a"] - before, 1);
    }

    #[test]
    fn waiting_for_an_approval_does_not_mint() {
        let mut state = EngineState::new(0);
        let waiting = SeatActivity {
            busy: true,
            ..activity("a", false, &[])
        };
        state.tick(&[waiting.clone()], 0);
        state.tick(&[waiting], 1000);
        assert_eq!(state.rate, 0);
        assert!(state.unflushed.is_empty());
    }

    fn chat(seat: &str, thread_key: &str, content: ChatContent) -> ChatEntry {
        let at = chrono::DateTime::from_timestamp_millis(0).unwrap();
        ChatEntry {
            id: "e".into(),
            seq: 1,
            seat_id: seat.into(),
            project_id: "p".into(),
            thread_key: thread_key.into(),
            turn_id: "t".into(),
            created_at: at,
            updated_at: at,
            rewound_at: None,
            turn_status: acr_core::sqlite::chat::ChatTurnStatus::Streaming,
            truncated: false,
            attachments: Vec::new(),
            content,
        }
    }

    #[test]
    fn output_refreshes_only_the_worker_that_wrote_it() {
        let mut state = EngineState::new(0);
        let said = || ChatContent::Assistant {
            text: "done".into(),
            author_label: "Claude".into(),
        };
        state.note_output(&chat("a", "child:a:c1", said()), 5);
        assert_eq!(state.clock.children.get(&("a".into(), "c1".into())), Some(&5));
        assert_eq!(state.clock.seats.get("a"), None, "a child's output is not the lead's");
        let prompt = ChatContent::User {
            text: "next".into(),
            client_request_id: None,
            delivery: None,
            btw_mentions: Vec::new(),
        };
        state.note_output(&chat("a", "a", prompt), 6);
        assert_eq!(state.clock.seats.get("a"), None, "a queued prompt is not output");
        state.note_output(&chat("a", "a", said()), 7);
        assert_eq!(state.clock.seats.get("a"), Some(&7));
        // Project Talk: the coordinator writes to the pod thread, and that is its output.
        state.note_output(&chat("a", "pod:p", said()), 8);
        assert_eq!(state.clock.seats.get("a"), Some(&8));
        // The lead's prompt shown on a subagent's thread is not the subagent's output.
        let child_prompt = ChatEntry {
            id: format!("{}abc", crate::chat::CHILD_PROMPT_ID_PREFIX),
            ..chat("a", "child:a:c2", said())
        };
        state.note_output(&child_prompt, 9);
        assert_eq!(state.clock.children.get(&("a".into(), "c2".into())), None);
    }

    #[test]
    fn whole_coins_advance_the_revision_at_a_steady_rate() {
        let mut state = EngineState::new(0);
        let seats = [activity("a", true, &[])];
        state.tick(&seats, 0);
        state.tick(&seats, 1000);
        let steady = state.revision;
        state.tick(&seats, 2000);
        assert_eq!(state.rate, 1, "the rate did not change");
        assert!(state.revision > steady, "a new coin moves the revision on");
        state.tick(&seats, 2500);
        let half = state.revision;
        state.tick(&seats, 2900);
        assert_eq!(state.revision, half, "no whole coin, no bump");
    }

    #[test]
    fn a_lead_turn_completes_once() {
        let mut state = EngineState::new(0);
        assert!(state.note_turn_completed("a", "turn-1".into()));
        assert!(!state.note_turn_completed("a", "turn-1".into()));
        assert!(state.note_turn_completed("a", "turn-2".into()));
    }

    #[test]
    fn a_spectator_called_to_work_leaves_the_match_running() {
        let mut state = EngineState::new(0);
        let script = generate_arcade_match(2024, acr_core::coins::ArcadePlayStyle::Daring)
            .script("m".into(), 0, 0);
        state.outings.insert(
            "o-1".into(),
            AgentOuting {
                outing_id: "o-1".into(),
                seat_id: "player".into(),
                kind: OutingKind::Arcade,
                object_id: "arcade".into(),
                target_seat_id: None,
                gift: None,
                cost: 50,
                phase: OutingPhase::Started,
                started_at: Utc::now(),
                ends_at_ms: 1,
                arcade_match: Some(script),
                spectators: vec!["fan".into(), "other".into()],
                new_best: false,
            },
        );
        let changed = state.stop_watching("fan");
        assert_eq!(changed.len(), 1);
        assert_eq!(changed[0].outing_id, "o-1");
        assert_eq!(changed[0].phase, OutingPhase::Started);
        assert_eq!(changed[0].spectators, ["other"]);
        assert_eq!(state.outings["o-1"].spectators, ["other"]);
        assert!(state.stop_watching("fan").is_empty());
    }

    #[test]
    fn activity_strings_stay_stable_for_the_web_parser() {
        assert_eq!(TREAT_GIVEN_TITLE, "Treat given");
        assert_eq!(ARCADE_RECORD_TITLE, "Arcade record");
        let details: Vec<String> = TreatKind::ALL
            .into_iter()
            .map(|treat| treat_given_detail(treat, treat.price()))
            .collect();
        assert_eq!(
            details,
            [
                "Headpat",
                "Honey Scone (+300 coins)",
                "Mana Parfait (+1200 coins)",
                "MVP Trophy (+3600 coins)",
            ]
        );
        assert_eq!(arcade_record_detail(1234), "New best score: 1234");
    }

    #[test]
    fn the_presence_lease_expires() {
        let mut state = EngineState::new(0);
        state.presence.insert("desktop".into(), 75_000);
        assert!(state.presence_active(74_999));
        assert!(!state.presence_active(75_000));
    }

    fn outing(kind: OutingKind, seat: &str, object: &str) -> AgentOuting {
        AgentOuting {
            outing_id: format!("outing-{}", Uuid::new_v4().simple()),
            seat_id: seat.into(),
            kind,
            object_id: object.into(),
            target_seat_id: None,
            gift: None,
            cost: kind.cost(),
            phase: OutingPhase::Started,
            started_at: Utc::now(),
            ends_at_ms: 0,
            arcade_match: (kind == OutingKind::Arcade).then(|| {
                let style = acr_core::coins::ArcadePlayStyle::Steady;
                generate_arcade_match(7, style).script("m-1".into(), 0, 0)
            }),
            spectators: Vec::new(),
            new_best: false,
        }
    }

    async fn finish(engine: &CoinEngine, outing: AgentOuting) {
        engine
            .lock()
            .outings
            .insert(outing.outing_id.clone(), outing.clone());
        engine.finish_outing(outing).await;
    }

    #[tokio::test]
    async fn finished_gifts_and_arcade_records_leave_quiet_notices_and_coffee_does_not() {
        use acr_core::mailbox::{MailboxKind, MailboxQuery};

        let mut config = crate::DaemonConfig::for_testing();
        config.seed_starter_campus = true;
        let daemon = crate::DaemonHandle::bootstrap(config).await.unwrap();
        let engine = daemon.coins().clone();
        let mut events = daemon.subscribe_events();
        let (claude, gpt) = ("seat-claude-lead", "seat-gpt-lead");

        let coffee = outing(OutingKind::Coffee, claude, "obj-cafe");
        finish(&engine, coffee).await;
        // With no window open the gift is delivered without a walk.
        let seat = |id: &'static str| async { daemon.store().get_seat(id).await.unwrap() };
        let (giver, teammate) = (seat(gpt).await, seat(claude).await);
        let left = engine
            .give_gift(&giver, &teammate, GiftKind::Headpat, Some("thanks"))
            .await
            .unwrap();
        assert_eq!(left, 0);
        assert!(engine.lock().outings.is_empty());
        // With one open it is carried over, once at a time, and arriving writes no second notice.
        engine.set_presence("desktop", true);
        for gift in [GiftKind::Headpat, GiftKind::Headpat] {
            engine.give_gift(&teammate, &giver, gift, None).await.unwrap();
        }
        let walks: Vec<_> = engine.lock().outings.values().cloned().collect();
        assert_eq!(walks.len(), 1);
        assert_eq!(walks[0].target_seat_id.as_deref(), Some(gpt));
        assert_eq!((walks[0].gift, walks[0].cost), (Some(GiftKind::Headpat), 0));
        assert_eq!(Some(&walks[0].object_id), giver.seat_object_id.as_ref());
        engine.finish_outing(walks[0].clone()).await;
        engine.set_presence("desktop", false);
        let arcade = outing(OutingKind::Arcade, claude, "obj-arcade");
        let score = arcade.arcade_match.as_ref().unwrap().score;
        assert!(score > 0, "seed 7 scores");
        finish(&engine, arcade).await;
        // A second, lower score is no record.
        let mut lower = outing(OutingKind::Arcade, claude, "obj-arcade");
        lower.arcade_match.as_mut().unwrap().score = score - 1;
        finish(&engine, lower).await;

        let peek = MailboxQuery {
            unread_only: false,
            mark_read: false,
            ..MailboxQuery::default()
        };
        let page = daemon
            .store()
            .read_mailbox(&claude.to_owned(), &peek, Utc::now())
            .await
            .unwrap();
        let kinds: Vec<_> = page.items.iter().map(|item| item.kind).collect();
        assert_eq!(
            kinds,
            [MailboxKind::ArcadeRecord, MailboxKind::PeerGiftReceived]
        );
        assert_eq!(page.items[0].metadata["score"], score);
        assert_eq!(page.items[0].metadata["previousBest"], 0);
        assert_eq!(page.items[1].metadata["senderSeatId"], gpt);
        assert_eq!(page.items[1].metadata["note"], "thanks");
        let gpt_seat: SeatId = gpt.into();
        let gpt_unread = daemon.store().mailbox_unread(&gpt_seat).await;
        assert_eq!(gpt_unread.unwrap().total(), 2);

        let mut whiteboard_updates = 0;
        while let Ok(event) = events.try_recv() {
            match event {
                DaemonEvent::WhiteboardUpdated { .. } => whiteboard_updates += 1,
                DaemonEvent::SeatMoveRequested { .. } => panic!("a notice moved an agent"),
                _ => {}
            }
        }
        assert_eq!(whiteboard_updates, 4);
        let inbox: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM agent_inbox")
            .fetch_one(daemon.db_pool())
            .await
            .unwrap();
        assert_eq!(inbox, 0, "notices never reach the inbox");
    }
}
