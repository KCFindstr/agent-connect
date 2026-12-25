//! What an agent may do in its room: how often, where it can walk, and what it recently did.

use std::collections::{HashMap, VecDeque};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use acr_core::domain::{SeatInstance, SeatLifecycleState, StationKind, TownObject};
use acr_core::ids::{ProjectId, SeatId};
use acr_core::sqlite::world::extract_rug_bounds;
use chrono::{DateTime, Utc};
use serde::Serialize;

/// The emotes a character can play, in the order of `RIG_EMOTES` in the web app.
pub const EMOTES: [&str; 8] = [
    "wave", "nod", "sparkle", "coffee", "happy", "focused", "think", "cheer",
];
pub const EMOTIONS: [&str; 5] = ["neutral", "happy", "focused", "thinking", "celebrate"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum RoomAction {
    Speak,
    AskUser,
    Emote,
    Move,
    Gift,
}

impl RoomAction {
    /// `(burst, per minute)`.
    fn limit(self) -> (f64, f64) {
        match self {
            Self::Speak => (3.0, 8.0),
            Self::AskUser => (2.0, 4.0),
            Self::Emote => (4.0, 12.0),
            Self::Move => (2.0, 6.0),
            Self::Gift => (2.0, 1.0),
        }
    }
}

struct Bucket {
    tokens: f64,
    at: Instant,
}

/// One token bucket per seat and action.
#[derive(Default)]
pub(crate) struct RoomLimits(Mutex<HashMap<(SeatId, RoomAction), Bucket>>);

impl RoomLimits {
    /// `Err` holds the seconds until the next one is allowed.
    pub(crate) fn take(&self, seat_id: &str, action: RoomAction, now: Instant) -> Result<(), u64> {
        let (burst, per_minute) = action.limit();
        let Ok(mut buckets) = self.0.lock() else {
            return Err(60);
        };
        let bucket = buckets
            .entry((seat_id.to_owned(), action))
            .or_insert(Bucket {
                tokens: burst,
                at: now,
            });
        let passed = now.saturating_duration_since(bucket.at).as_secs_f64();
        bucket.tokens = (bucket.tokens + passed * per_minute / 60.0).min(burst);
        bucket.at = now;
        if bucket.tokens >= 1.0 {
            bucket.tokens -= 1.0;
            return Ok(());
        }
        Err(((1.0 - bucket.tokens) * 60.0 / per_minute).ceil() as u64)
    }
}

fn kind_name(kind: StationKind) -> Option<&'static str> {
    Some(match kind {
        StationKind::CodingDesk => "coding_desk",
        StationKind::BrowserBay => "browser_bay",
        StationKind::DrawingCorner => "drawing_corner",
        StationKind::ResearchNook => "research_nook",
        StationKind::GuildWhiteboard => "guild_whiteboard",
        StationKind::QuestBell => "quest_bell",
        StationKind::Decor | StationKind::RugPod => return None,
    })
}

const MAX_LISTED: usize = 16;

/// Default spatial radius (in grid tiles, Chebyshev distance) for `world_look`.
pub(crate) const WORLD_LOOK_RADIUS_TILES: i32 = 18;
pub(crate) const WORLD_LOOK_MIN_RADIUS_TILES: i32 = 4;
pub(crate) const WORLD_LOOK_MAX_RADIUS_TILES: i32 = 32;
/// Cap on per-project stations returned for each neighboring pod in `world_look` campus scope.
pub(crate) const WORLD_LOOK_OTHER_PROJECT_STATIONS_CAP: usize = 12;

/// Computes a seat's anchor tile `(gx, gz)`:
/// 1. Its seated object (`seat.seat_object_id`)
/// 2. Its project's rug center (`StationKind::RugPod`)
/// 3. The first object belonging to its project
/// 4. Fallback `(0, 0)`
pub(crate) fn seat_anchor_tile(seat: &SeatInstance, objects: &[TownObject]) -> (i32, i32) {
    if let Some(seat_obj_id) = seat.seat_object_id.as_deref() {
        if let Some(obj) = objects.iter().find(|o| o.id == seat_obj_id) {
            return (obj.gx, obj.gz);
        }
    }
    if let Some(rug) = objects
        .iter()
        .find(|o| o.kind == StationKind::RugPod && o.project_id.as_deref() == Some(seat.project_id.as_str()))
    {
        let bounds = extract_rug_bounds(rug);
        return (
            bounds.gx + (bounds.w as i32) / 2,
            bounds.gz + (bounds.h as i32) / 2,
        );
    }
    if let Some(obj) = objects
        .iter()
        .find(|o| o.project_id.as_deref() == Some(seat.project_id.as_str()))
    {
        return (obj.gx, obj.gz);
    }
    (0, 0)
}

/// Grid Chebyshev distance (`max(|dx|, |dz|)`) between two tiles.
pub(crate) fn tile_chebyshev_distance(a: (i32, i32), b: (i32, i32)) -> i32 {
    (a.0 - b.0).abs().max((a.1 - b.1).abs())
}

/// Squared Euclidean distance between two tiles (for closest-first sorting).
pub(crate) fn tile_squared_distance(a: (i32, i32), b: (i32, i32)) -> i64 {
    let dx = i64::from(a.0) - i64::from(b.0);
    let dz = i64::from(a.1) - i64::from(b.1);
    dx * dx + dz * dz
}

/// Minimum `(chebyshev, squared)` distance from `anchor` to any rug tile or object of `project_id`.
pub(crate) fn project_distance_from_anchor(
    anchor: (i32, i32),
    project_id: &str,
    objects: &[TownObject],
) -> Option<(i32, i64)> {
    let mut best: Option<(i32, i64)> = None;
    for obj in objects
        .iter()
        .filter(|o| o.project_id.as_deref() == Some(project_id))
    {
        let point = if obj.kind == StationKind::RugPod {
            let bounds = extract_rug_bounds(obj);
            let min_x = bounds.gx;
            let max_x = bounds.gx + (bounds.w as i32).saturating_sub(1);
            let min_z = bounds.gz;
            let max_z = bounds.gz + (bounds.h as i32).saturating_sub(1);
            (anchor.0.clamp(min_x, max_x), anchor.1.clamp(min_z, max_z))
        } else {
            (obj.gx, obj.gz)
        };
        let dist = (
            tile_chebyshev_distance(anchor, point),
            tile_squared_distance(anchor, point),
        );
        if best.is_none_or(|curr| dist < curr) {
            best = Some(dist);
        }
    }
    best
}

/// Why `world_move_to` will not walk somewhere.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum WalkRefusal {
    /// Nothing by that name; holds a short list of valid targets.
    Unknown(String),
    /// It is another project's: its object, its seat, or something standing on its carpet.
    OtherProject,
}

/// Objects a seat may walk up to: its own project's, and shared ones (no project) that do not
/// stand on another project's carpet. Carpets themselves are floor, never a destination.
pub(crate) fn walkable_objects<'a>(
    seat: &SeatInstance,
    objects: &'a [TownObject],
) -> Vec<&'a TownObject> {
    let foreign_rugs: Vec<_> = objects
        .iter()
        .filter(|object| {
            object.kind == StationKind::RugPod
                && object
                    .project_id
                    .as_deref()
                    .is_some_and(|project| project != seat.project_id)
        })
        .map(extract_rug_bounds)
        .collect();
    let mut own: Vec<&TownObject> = Vec::new();
    let mut shared: Vec<&TownObject> = Vec::new();
    for object in objects {
        if object.kind == StationKind::RugPod {
            continue;
        }
        match object.project_id.as_deref() {
            Some(project) if project == seat.project_id => own.push(object),
            None if !foreign_rugs
                .iter()
                .any(|rug| rug.contains(object.gx, object.gz)) =>
            {
                shared.push(object)
            }
            _ => {}
        }
    }
    // The seat's own project comes first, so a station kind finds its own whiteboard.
    own.extend(shared);
    own
}

/// Where `target` leads: `desk`, `object:<id>` or `seat:<id>`.
pub(crate) fn walk_target(
    seat: &SeatInstance,
    seats: &[SeatInstance],
    objects: &[TownObject],
    target: &str,
) -> Result<String, WalkRefusal> {
    let target = target.trim();
    if target == "desk" {
        return Ok("desk".into());
    }
    let reachable = walkable_objects(seat, objects);
    let peers: Vec<&SeatInstance> = seats
        .iter()
        .filter(|peer| {
            peer.project_id == seat.project_id
                && peer.seat_id != seat.seat_id
                && peer.lifecycle_state == SeatLifecycleState::Active
        })
        .collect();
    let plain = target
        .strip_prefix("object:")
        .or_else(|| target.strip_prefix("seat:"))
        .unwrap_or(target);
    if let Some(object) = reachable.iter().find(|object| object.id == plain) {
        return Ok(format!("object:{}", object.id));
    }
    if objects
        .iter()
        .any(|object| object.id == plain && object.kind != StationKind::RugPod)
    {
        return Err(WalkRefusal::OtherProject);
    }
    if let Some(object) = reachable
        .iter()
        .find(|object| kind_name(object.kind) == Some(plain))
    {
        return Ok(format!("object:{}", object.id));
    }
    // Shared decor has no station kind; its asset id (`prop_cafe`) names it.
    if let Some(object) = reachable
        .iter()
        .find(|object| object.kind == StationKind::Decor && object.asset_id == plain)
    {
        return Ok(format!("object:{}", object.id));
    }
    if let Some(peer) = peers
        .iter()
        .find(|peer| peer.seat_id == plain || peer.display_name.eq_ignore_ascii_case(plain))
    {
        return Ok(format!("seat:{}", peer.seat_id));
    }
    if plain != seat.seat_id
        && !plain.eq_ignore_ascii_case(&seat.display_name)
        && seats.iter().any(|other| {
            (other.seat_id == plain || other.display_name.eq_ignore_ascii_case(plain))
                && other.project_id != seat.project_id
                && other.lifecycle_state == SeatLifecycleState::Active
        })
    {
        return Err(WalkRefusal::OtherProject);
    }
    let mut valid = vec!["desk".to_owned()];
    let mut add = |name: &str| {
        if !valid.iter().any(|entry| entry == name) {
            valid.push(name.to_owned());
        }
    };
    // Own stations, then teammates, then shared furniture: the closest things first.
    for object in reachable
        .iter()
        .filter(|object| object.project_id.is_some())
    {
        if let Some(name) = kind_name(object.kind) {
            add(name);
        }
    }
    for peer in &peers {
        add(&peer.seat_id);
    }
    for object in reachable
        .iter()
        .filter(|object| object.project_id.is_none())
    {
        let name = kind_name(object.kind)
            .or_else(|| (object.kind == StationKind::Decor).then_some(object.asset_id.as_str()));
        if let Some(name) = name {
            add(name);
        }
    }
    valid.truncate(MAX_LISTED);
    Err(WalkRefusal::Unknown(valid.join(", ")))
}

/// The reader of the room log sees this many events at most per call.
pub(crate) const ROOM_LOG_PAGE: usize = 30;
const ROOM_LOG_CAPACITY: usize = 256;
const ROOM_LOG_MAX_AGE: Duration = Duration::from_secs(30 * 60);

/// What a seat did in the room. Only one of the detail fields is set, per `kind`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoomEvent {
    pub seq: u64,
    pub at: DateTime<Utc>,
    pub kind: RoomEventKind,
    pub seat_id: SeatId,
    pub display_name: String,
    pub project_id: ProjectId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emotion: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip)]
    recorded: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RoomEventKind {
    Speak,
    Emote,
    Move,
}

/// What happened, before the log numbers it.
pub(crate) enum RoomDeed {
    Speak {
        text: String,
        emotion: Option<String>,
    },
    Emote(String),
    Move(String),
}

#[derive(Default)]
struct RoomLogInner {
    last_seq: u64,
    events: VecDeque<RoomEvent>,
}

/// The last few minutes of speech, emotes and walks, kept in memory for `world_recent_events`.
/// A restart forgets them, like the bubbles on screen.
#[derive(Default)]
pub(crate) struct RoomLog(Mutex<RoomLogInner>);

impl RoomLog {
    pub(crate) fn record(&self, seat: &SeatInstance, deed: RoomDeed) {
        let Ok(mut log) = self.0.lock() else {
            return;
        };
        log.last_seq += 1;
        let mut event = RoomEvent {
            seq: log.last_seq,
            at: Utc::now(),
            kind: RoomEventKind::Speak,
            seat_id: seat.seat_id.clone(),
            display_name: seat.display_name.clone(),
            project_id: seat.project_id.clone(),
            text: None,
            emotion: None,
            emote: None,
            target: None,
            recorded: Some(Instant::now()),
        };
        match deed {
            RoomDeed::Speak { text, emotion } => {
                event.text = Some(text);
                event.emotion = emotion;
            }
            RoomDeed::Emote(emote) => {
                event.kind = RoomEventKind::Emote;
                event.emote = Some(emote);
            }
            RoomDeed::Move(target) => {
                event.kind = RoomEventKind::Move;
                event.target = Some(target);
            }
        }
        log.events.push_back(event);
        while log.events.len() > ROOM_LOG_CAPACITY {
            log.events.pop_front();
        }
    }

    /// Events newer than `after_seq` that `keep` accepts, oldest first, at most `limit` of the most
    /// recent ones; with the newest sequence number in the log.
    pub(crate) fn read(
        &self,
        after_seq: u64,
        limit: usize,
        keep: impl Fn(&RoomEvent) -> bool,
    ) -> (Vec<RoomEvent>, u64) {
        let Ok(mut log) = self.0.lock() else {
            return (Vec::new(), 0);
        };
        while log
            .events
            .front()
            .and_then(|event| event.recorded)
            .is_some_and(|at| at.elapsed() > ROOM_LOG_MAX_AGE)
        {
            log.events.pop_front();
        }
        let mut picked: Vec<RoomEvent> = log
            .events
            .iter()
            .rev()
            .filter(|event| event.seq > after_seq && keep(event))
            .take(limit)
            .cloned()
            .collect();
        picked.reverse();
        (picked, log.last_seq)
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;

    #[test]
    fn each_action_has_its_own_burst_and_rate() {
        let limits = RoomLimits::default();
        let start = Instant::now();
        for (action, burst, seconds) in [
            (RoomAction::Speak, 3, 8),
            (RoomAction::Emote, 4, 5),
            (RoomAction::Move, 2, 10),
        ] {
            for _ in 0..burst {
                assert!(limits.take("a", action, start).is_ok());
            }
            assert_eq!(limits.take("a", action, start), Err(seconds));
            assert!(limits.take("b", action, start).is_ok());
            let later = start + Duration::from_secs(seconds);
            assert!(limits.take("a", action, later).is_ok());
            assert!(limits.take("a", action, later).is_err());
        }
        // A long quiet time never saves up more than one burst.
        let much_later = start + Duration::from_secs(3600);
        for _ in 0..3 {
            assert!(limits.take("a", RoomAction::Speak, much_later).is_ok());
        }
        assert!(limits.take("a", RoomAction::Speak, much_later).is_err());
    }

    /// The starter campus with a bay, a nook and a cafe table added, plus another project: its
    /// carpet at (20, 20), a bay on it, a shared sofa standing on that carpet, a shared sofa on
    /// open floor, and one of its seats.
    fn campus() -> (SeatInstance, Vec<SeatInstance>, Vec<TownObject>) {
        let seed = acr_core::settings::StarterCampusSeed::build();
        let me = seed
            .seats
            .iter()
            .find(|seat| seat.seat_id == "seat-claude-lead")
            .unwrap()
            .clone();
        let mut seats = seed.seats.clone();
        let mut stranger = me.clone();
        stranger.seat_id = "seat-other".into();
        stranger.project_id = "proj-other".into();
        seats.push(stranger);
        let mut objects = seed.objects.clone();
        let mut place =
            |id: &str, kind: StationKind, asset: &str, gx: i32, gz: i32, project: Option<&str>| {
                let mut metadata = serde_json::Map::new();
                if kind == StationKind::RugPod {
                    metadata.insert("w".into(), 4.into());
                    metadata.insert("h".into(), 4.into());
                }
                objects.push(TownObject {
                    id: id.into(),
                    kind,
                    asset_id: asset.into(),
                    gx,
                    gz,
                    rot: 0,
                    project_id: project.map(Into::into),
                    metadata,
                });
            };
        let starter_project = me.project_id.as_str();
        place(
            "obj-browser-bay-1",
            StationKind::BrowserBay,
            "browser_bay",
            6,
            2,
            Some(starter_project),
        );
        place(
            "obj-research-nook-1",
            StationKind::ResearchNook,
            "research_nook",
            1,
            6,
            None,
        );
        place("obj-cafe-1", StationKind::Decor, "prop_cafe", 7, 7, None);
        place(
            "obj-rug-other",
            StationKind::RugPod,
            "rug_pod",
            20,
            20,
            Some("proj-other"),
        );
        place(
            "obj-bay-other",
            StationKind::BrowserBay,
            "browser_bay",
            21,
            21,
            Some("proj-other"),
        );
        place(
            "obj-sofa-on-other-rug",
            StationKind::Decor,
            "prop_sofa",
            23,
            23,
            None,
        );
        place(
            "obj-sofa-shared",
            StationKind::Decor,
            "prop_sofa",
            12,
            12,
            None,
        );
        (me, seats, objects)
    }

    #[test]
    fn shared_furniture_is_reachable_and_other_carpets_are_not() {
        let (me, seats, objects) = campus();
        let go = |target: &str| walk_target(&me, &seats, &objects, target);
        let ok = |led: &str| Ok(led.to_owned());
        assert_eq!(go("desk"), ok("desk"));
        // Shared, by id, object form, asset id or station kind.
        assert_eq!(go("obj-cafe-1"), ok("object:obj-cafe-1"));
        assert_eq!(go("object:obj-cafe-1"), ok("object:obj-cafe-1"));
        assert_eq!(go("prop_cafe"), ok("object:obj-cafe-1"));
        assert_eq!(go("research_nook"), ok("object:obj-research-nook-1"));
        // Shared but standing on the seat's own carpet.
        assert_eq!(go("quest_bell"), ok("object:obj-quest-bell-1"));
        // A kind finds the seat's own station first, never another project's.
        assert_eq!(go("browser_bay"), ok("object:obj-browser-bay-1"));
        assert_eq!(go("prop_sofa"), ok("object:obj-sofa-shared"));
        assert_eq!(go("seat:seat-gpt-lead"), ok("seat:seat-gpt-lead"));
        // Another project's object, seat, or anything on its carpet.
        for target in [
            "obj-bay-other",
            "object:obj-sofa-on-other-rug",
            "seat-other",
            "seat:seat-other",
        ] {
            assert_eq!(go(target), Err(WalkRefusal::OtherProject), "{target}");
        }
        // Carpets are floor, not a destination; nor is the seat itself.
        for target in [
            "obj-rug-other",
            "obj-rug-starter-guild",
            "seat-claude-lead",
            "the moon",
        ] {
            assert!(
                matches!(go(target), Err(WalkRefusal::Unknown(_))),
                "{target}"
            );
        }
        let Err(WalkRefusal::Unknown(valid)) = go("nowhere") else {
            panic!("a list of valid targets");
        };
        assert!(valid.starts_with("desk, coding_desk"), "{valid}");
        let at = |name: &str| {
            valid
                .find(name)
                .unwrap_or_else(|| panic!("{name} in {valid}"))
        };
        assert!(
            at("seat-gpt-lead") < at("research_nook"),
            "teammates before shared furniture"
        );
        assert!(at("prop_cafe") > 0);
        assert!(!valid.contains("other"), "{valid}");
    }

    #[test]
    fn the_room_log_keeps_the_newest_events_in_order() {
        let (me, ..) = campus();
        let log = RoomLog::default();
        for index in 0..(ROOM_LOG_CAPACITY + 10) {
            log.record(&me, RoomDeed::Emote(format!("e{index}")));
        }
        log.record(
            &me,
            RoomDeed::Speak {
                text: "hi".into(),
                emotion: None,
            },
        );
        let (events, latest) = log.read(0, 3, |_| true);
        assert_eq!(latest, (ROOM_LOG_CAPACITY + 11) as u64);
        let seqs: Vec<u64> = events.iter().map(|event| event.seq).collect();
        assert_eq!(seqs, [latest - 2, latest - 1, latest]);
        assert_eq!(events[2].kind, RoomEventKind::Speak);
        assert!(log.read(latest, 3, |_| true).0.is_empty());
        let (all, _) = log.read(0, usize::MAX, |_| true);
        assert_eq!(all.len(), ROOM_LOG_CAPACITY, "the oldest are forgotten");
        assert!(log
            .read(0, 5, |event| event.kind == RoomEventKind::Move)
            .0
            .is_empty());
    }
}
