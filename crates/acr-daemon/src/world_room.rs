//! What an agent may do in its room: how often, and where it can walk.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;

use acr_core::domain::{SeatInstance, SeatLifecycleState, StationKind, TownObject};
use acr_core::ids::SeatId;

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
}

impl RoomAction {
    /// `(burst, per minute)`.
    fn limit(self) -> (f64, f64) {
        match self {
            Self::Speak => (3.0, 8.0),
            Self::AskUser => (2.0, 4.0),
            Self::Emote => (4.0, 12.0),
            Self::Move => (2.0, 6.0),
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

/// Where `target` leads: `desk`, `object:<id>` or `seat:<id>`. `Err` is a short list of targets.
pub(crate) fn walk_target(
    seat: &SeatInstance,
    seats: &[SeatInstance],
    objects: &[TownObject],
    target: &str,
) -> Result<String, String> {
    let target = target.trim();
    if target == "desk" {
        return Ok("desk".into());
    }
    let objects: Vec<&TownObject> = objects
        .iter()
        .filter(|object| object.project_id.as_deref() == Some(seat.project_id.as_str()))
        .collect();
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
    if let Some(object) = objects.iter().find(|object| object.id == plain) {
        return Ok(format!("object:{}", object.id));
    }
    if let Some(object) = objects
        .iter()
        .find(|object| kind_name(object.kind) == Some(plain))
    {
        return Ok(format!("object:{}", object.id));
    }
    if let Some(peer) = peers.iter().find(|peer| peer.seat_id == plain) {
        return Ok(format!("seat:{}", peer.seat_id));
    }
    let mut valid = vec!["desk".to_owned()];
    for object in &objects {
        if let Some(kind) = kind_name(object.kind) {
            if !valid.iter().any(|entry| entry == kind) {
                valid.push(kind.into());
            }
        }
    }
    valid.extend(peers.iter().map(|peer| peer.seat_id.clone()));
    valid.truncate(MAX_LISTED);
    Err(valid.join(", "))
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
}
