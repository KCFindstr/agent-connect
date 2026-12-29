//! Agent mailbox: non-essential notices (treats, headpats, peer gifts, arcade records) that land
//! in the recipient's mailbox and as a notice on the project Whiteboard (GitHub issue #32).
//!
//! Notices never wake, steer or queue a turn. Agents read them with `world_read_mailbox`, and
//! every `acr_world` tool reply carries a short reminder while unread notices remain. The same
//! tool and reminder cover what else a busy agent has not seen: messages that wait for its turn to
//! end (they stay in the inbox, which delivers those it does not read) and its unseen quests.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::coins::{GiftKind, TreatKind};
use crate::error::{CoreError, CoreResult, RejectionCode};
use crate::ids::{ProjectId, SeatId};
use crate::inbox::InboxItem;
use crate::prompt_templates::normalize_locale;
use crate::whiteboard::WhiteboardTask;

/// Oldest items beyond this many per seat are pruned on insert.
pub const MAILBOX_RETENTION_PER_SEAT: i64 = 500;
pub const MAILBOX_DEFAULT_LIMIT: u32 = 20;
pub const MAILBOX_MAX_LIMIT: u32 = 50;
/// Unseen quests one read returns at most.
pub const MAILBOX_TASKS: i64 = 10;
const CURSOR_PREFIX: &str = "mbx1_";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MailboxKind {
    TreatReceived,
    HeadpatReceived,
    PeerGiftReceived,
    ArcadeRecord,
}

impl MailboxKind {
    pub const ALL: [MailboxKind; 4] = [
        MailboxKind::TreatReceived,
        MailboxKind::HeadpatReceived,
        MailboxKind::PeerGiftReceived,
        MailboxKind::ArcadeRecord,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::TreatReceived => "treat_received",
            Self::HeadpatReceived => "headpat_received",
            Self::PeerGiftReceived => "peer_gift_received",
            Self::ArcadeRecord => "arcade_record",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|kind| kind.as_str() == raw)
    }

    /// The notice a user treat makes: headpats have their own kind.
    pub fn for_treat(treat: TreatKind) -> Self {
        if treat == TreatKind::Headpat {
            Self::HeadpatReceived
        } else {
            Self::TreatReceived
        }
    }
}

/// A notice to deliver. Names and the project are resolved from the recipient's seat when it is
/// written, so a notice for a seat that is gone is dropped.
#[derive(Debug, Clone, PartialEq)]
pub struct NewNotice {
    pub recipient_seat_id: SeatId,
    pub kind: MailboxKind,
    /// What the notice is about (the treat id for treats), so an undo can retract it.
    pub source_ref: Option<String>,
    /// Kind-specific camelCase facts: `treatId`, `treatKind`, `giftKind`, `coins`, `note`,
    /// `senderSeatId`, `outingId`, `objectId`, `score`, `previousBest`.
    pub metadata: Map<String, Value>,
}

impl NewNotice {
    pub fn treat(
        seat_id: &str,
        treat_id: &str,
        treat: TreatKind,
        coins: i64,
        note: Option<&str>,
    ) -> Self {
        let mut metadata = Map::new();
        metadata.insert("treatId".into(), treat_id.into());
        metadata.insert("treatKind".into(), treat.as_str().into());
        metadata.insert("coins".into(), coins.into());
        metadata.insert("note".into(), note.map_or(Value::Null, Value::from));
        Self {
            recipient_seat_id: seat_id.to_owned(),
            kind: MailboxKind::for_treat(treat),
            source_ref: Some(treat_id.to_owned()),
            metadata,
        }
    }

    /// `coins` is what the recipient's purse gained, 0 for a drink, a snack or a headpat.
    pub fn peer_gift(
        recipient: &str,
        sender: &str,
        gift_id: &str,
        gift: GiftKind,
        coins: i64,
        note: Option<&str>,
    ) -> Self {
        let mut metadata = Map::new();
        metadata.insert("senderSeatId".into(), sender.into());
        metadata.insert("giftKind".into(), gift.as_str().into());
        metadata.insert("coins".into(), coins.into());
        metadata.insert("note".into(), note.map_or(Value::Null, Value::from));
        Self {
            recipient_seat_id: recipient.to_owned(),
            kind: MailboxKind::PeerGiftReceived,
            source_ref: Some(gift_id.to_owned()),
            metadata,
        }
    }

    pub fn arcade_record(
        seat_id: &str,
        outing_id: &str,
        object_id: &str,
        score: i64,
        previous_best: i64,
    ) -> Self {
        let mut metadata = Map::new();
        metadata.insert("outingId".into(), outing_id.into());
        metadata.insert("objectId".into(), object_id.into());
        metadata.insert("score".into(), score.into());
        metadata.insert("previousBest".into(), previous_best.into());
        Self {
            recipient_seat_id: seat_id.to_owned(),
            kind: MailboxKind::ArcadeRecord,
            source_ref: Some(outing_id.to_owned()),
            metadata,
        }
    }
}

/// The notice part of a Whiteboard post (`whiteboard_posts.notice_json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WhiteboardNotice {
    pub kind: MailboxKind,
    pub recipient_seat_id: SeatId,
    pub recipient_name: String,
    #[serde(default)]
    pub metadata: Value,
}

/// One mailbox item as `world_read_mailbox` returns it (snake_case, like the tool's arguments).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MailboxItem {
    pub id: String,
    pub kind: MailboxKind,
    pub title: String,
    pub body: String,
    pub metadata: Value,
    pub created_at: DateTime<Utc>,
    /// When it was read, after this call's `mark_read` step.
    pub read_at: Option<DateTime<Utc>>,
    /// Whether it was unread before this call.
    pub unread: bool,
    pub project_id: Option<ProjectId>,
    pub whiteboard_post_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailboxQuery {
    pub unread_only: bool,
    pub kind: Option<MailboxKind>,
    pub limit: u32,
    /// Only items older than this `seq` (decoded from the opaque cursor).
    pub before_seq: Option<i64>,
    pub mark_read: bool,
}

impl Default for MailboxQuery {
    fn default() -> Self {
        Self {
            unread_only: true,
            kind: None,
            limit: MAILBOX_DEFAULT_LIMIT,
            before_seq: None,
            mark_read: true,
        }
    }
}

/// What a seat has not read yet.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct MailboxUnread {
    /// Messages that wait for its turn to end.
    pub messages: i64,
    /// Its quests that are new, edited or reopened.
    pub tasks: i64,
    pub notices: i64,
}

impl MailboxUnread {
    pub fn total(self) -> i64 {
        self.messages + self.tasks + self.notices
    }
}

/// One newest-first page of the mailbox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MailboxPage {
    /// Waiting messages, oldest first. Only on a first page without `kind`, like `tasks`.
    #[serde(skip)]
    pub messages: Vec<InboxItem>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tasks: Vec<WhiteboardTask>,
    pub items: Vec<MailboxItem>,
    /// Everything unread that is left in the whole mailbox after this call.
    pub unread_count: i64,
    /// Items matching `unread_only` and `kind` across all pages, counted before `mark_read`
    /// and ignoring the cursor.
    pub total_matching: i64,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}

/// What writing one notice produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoticeDelivery {
    pub item: MailboxItem,
    pub post: Option<crate::whiteboard::WhiteboardPost>,
}

/// What an undo removed: the projects whose Whiteboards changed and the seats whose mailboxes did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NoticeRetraction {
    pub project_ids: Vec<ProjectId>,
    pub seat_ids: Vec<SeatId>,
    pub post_ids: Vec<String>,
    pub item_ids: Vec<String>,
}

pub fn encode_cursor(seq: i64) -> String {
    format!("{CURSOR_PREFIX}{seq}")
}

/// Decodes a cursor from [`encode_cursor`], rejecting anything else.
pub fn decode_cursor(raw: &str) -> CoreResult<i64> {
    raw.strip_prefix(CURSOR_PREFIX)
        .filter(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
        .and_then(|digits| digits.parse::<i64>().ok())
        .filter(|seq| (1..=crate::ids::MAX_SAFE_JS_INT).contains(seq))
        .ok_or_else(|| {
            CoreError::rejected(
                RejectionCode::InvalidInput,
                "invalid mailbox cursor: pass next_cursor from an earlier world_read_mailbox reply",
            )
        })
}

/// Mailbox and Whiteboard text for a notice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoticeText {
    /// Mailbox title, addressed to the recipient.
    pub title: String,
    /// Mailbox body.
    pub body: String,
    /// Whiteboard fallback text for search and for apps that predate notices.
    pub content_md: String,
}

/// Names a notice mentions.
pub struct NoticeNames<'a> {
    pub user: &'a str,
    pub recipient: &'a str,
    pub sender: Option<&'a str>,
}

fn treat_label(treat: Option<&str>, zh: bool) -> &'static str {
    match (treat, zh) {
        (Some("mana_parfait"), false) => "Mana Parfait",
        (Some("mvp_trophy"), false) => "MVP Trophy",
        (Some("headpat"), false) => "Headpat",
        (Some("coffee"), false) => "Coffee",
        (Some("snack"), false) => "Snack",
        (_, false) => "Honey Scone",
        (Some("mana_parfait"), true) => "魔力芭菲",
        (Some("mvp_trophy"), true) => "MVP 奖杯",
        (Some("headpat"), true) => "摸摸头",
        (Some("coffee"), true) => "咖啡",
        (Some("snack"), true) => "点心",
        (_, true) => "蜂蜜司康",
    }
}

/// Renders a notice in the Guild's language.
pub fn render_notice_text(
    locale: &str,
    kind: MailboxKind,
    names: &NoticeNames<'_>,
    metadata: &Map<String, Value>,
) -> NoticeText {
    let zh = normalize_locale(locale) == "zh-CN";
    let int = |key: &str| metadata.get(key).and_then(Value::as_i64).unwrap_or(0);
    let note = metadata
        .get("note")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|note| !note.is_empty());
    let user = names.user;
    let who = names.recipient;
    let sender = names
        .sender
        .unwrap_or(if zh { "一位同伴" } else { "A teammate" });
    let (title, body, content_md) = match (kind, zh) {
        (MailboxKind::TreatReceived, false) => {
            let treat = treat_label(metadata.get("treatKind").and_then(Value::as_str), false);
            let coins = int("coins");
            (
                format!("{user} gave you a {treat} (+{coins} coins)"),
                note.map_or_else(
                    || format!("{coins} coins went to your purse. No note was attached."),
                    |note| {
                        format!("{coins} coins went to your purse. Note from {user}: \"{note}\"")
                    },
                ),
                format!("**{who}** received a {treat} (+{coins} coins) from {user}"),
            )
        }
        (MailboxKind::TreatReceived, true) => {
            let treat = treat_label(metadata.get("treatKind").and_then(Value::as_str), true);
            let coins = int("coins");
            (
                format!("{user} 送了你一份{treat}（+{coins} 金币）"),
                note.map_or_else(
                    || format!("{coins} 金币已放入你的钱包。没有附言。"),
                    |note| format!("{coins} 金币已放入你的钱包。{user} 的附言: 「{note}」"),
                ),
                format!("**{who}** 收到了 {user} 送的{treat}（+{coins} 金币）"),
            )
        }
        (MailboxKind::HeadpatReceived, false) => (
            format!("{user} gave you a headpat"),
            note.map_or_else(
                || "A small thank-you for your work.".to_owned(),
                |note| format!("Note from {user}: \"{note}\""),
            ),
            format!("**{who}** got a headpat from {user}"),
        ),
        (MailboxKind::HeadpatReceived, true) => (
            format!("{user} 摸了摸你的头"),
            note.map_or_else(
                || "一点小小的感谢。".to_owned(),
                |note| format!("{user} 的附言: 「{note}」"),
            ),
            format!("**{who}** 被 {user} 摸了摸头"),
        ),
        (MailboxKind::PeerGiftReceived, zh) => {
            let gift = metadata.get("giftKind").and_then(Value::as_str);
            let (label, coins) = (treat_label(gift, zh), int("coins"));
            let mut body = match (gift, zh) {
                _ if coins > 0 && zh => format!("{coins} 金币已放入你的钱包。"),
                _ if coins > 0 => format!("{coins} coins went to your purse."),
                (Some("headpat"), true) => "一点小小的感谢。".to_owned(),
                (Some("headpat"), false) => "A small thank-you.".to_owned(),
                (_, true) => "已送到你的工位。".to_owned(),
                (_, false) => "Delivered to your desk.".to_owned(),
            };
            if let Some(note) = note {
                body.push_str(&if zh {
                    format!("{sender} 的附言: 「{note}」")
                } else {
                    format!(" Note from {sender}: \"{note}\"")
                });
            }
            let amount = match (coins > 0, zh) {
                (false, _) => String::new(),
                (true, true) => format!("（+{coins} 金币）"),
                (true, false) => format!(" (+{coins} coins)"),
            };
            match (gift, zh) {
                (Some("headpat"), true) => (
                    format!("{sender} 摸了摸你的头"),
                    body,
                    format!("**{sender}** 摸了摸 **{who}** 的头"),
                ),
                (Some("headpat"), false) => (
                    format!("{sender} gave you a headpat"),
                    body,
                    format!("**{sender}** gave **{who}** a headpat"),
                ),
                (_, true) => (
                    format!("{sender} 送了你一份礼物: {label}{amount}"),
                    body,
                    format!("**{sender}** 送了 **{who}** 一份礼物: {label}{amount}"),
                ),
                (_, false) => (
                    format!("{sender} gave you a gift: {label}{amount}"),
                    body,
                    format!("**{sender}** gave **{who}** a gift: {label}{amount}"),
                ),
            }
        }
        (MailboxKind::ArcadeRecord, false) => {
            let (score, previous) = (int("score"), int("previousBest"));
            (
                format!("You set a new arcade record: {score}"),
                if previous > 0 {
                    format!("The previous best on this machine was {previous}.")
                } else {
                    "It is the first score on this machine.".to_owned()
                },
                format!("**{who}** set a new arcade record: {score}"),
            )
        }
        (MailboxKind::ArcadeRecord, true) => {
            let (score, previous) = (int("score"), int("previousBest"));
            (
                format!("你创下了街机新纪录: {score}"),
                if previous > 0 {
                    format!("这台机器之前的最高分是 {previous}。")
                } else {
                    "这是这台机器的第一个分数。".to_owned()
                },
                format!("**{who}** 创下了街机新纪录: {score}"),
            )
        }
    };
    let content_md = match (kind, note) {
        (MailboxKind::ArcadeRecord, _) | (_, None) => content_md,
        (_, Some(note)) => format!("{content_md}\n> {}", note.replace('\n', "\n> ")),
    };
    NoticeText {
        title,
        body,
        content_md,
    }
}

/// The reminder appended to `acr_world` tool replies while anything is unread.
pub fn render_unread_reminder(locale: &str, unread: MailboxUnread) -> String {
    let zh = normalize_locale(locale) == "zh-CN";
    let parts: Vec<String> = [
        (unread.messages, "message", "messages", "条未读消息"),
        (unread.tasks, "quest assigned to you", "quests assigned to you", "张指派给你的未读任务卡"),
        (unread.notices, "non-essential notice", "non-essential notices", "条未读的非紧急通知"),
    ]
    .into_iter()
    .filter(|(count, ..)| *count > 0)
    .map(|(count, one, many, label)| {
        if zh {
            format!("{count} {label}")
        } else {
            format!("{count} unread {}", if count == 1 { one } else { many })
        }
    })
    .collect();
    let only_notices = unread.total() == unread.notices;
    if zh {
        let when = if only_notices { "任务完成后" } else { "可随时" };
        format!("[信箱: {} - {when}调用 world_read_mailbox 查看]", parts.join("、"))
    } else {
        let when = if only_notices { "after your task" } else { "at any time" };
        format!("[Mailbox: {} - call world_read_mailbox {when}]", parts.join(", "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_round_trip_and_treats_pick_their_kind() {
        for kind in MailboxKind::ALL {
            assert_eq!(MailboxKind::parse(kind.as_str()), Some(kind));
            assert_eq!(serde_json::to_value(kind).unwrap(), kind.as_str());
        }
        assert_eq!(MailboxKind::parse("mint_collect"), None);
        assert_eq!(
            MailboxKind::for_treat(TreatKind::Headpat),
            MailboxKind::HeadpatReceived
        );
        assert_eq!(
            MailboxKind::for_treat(TreatKind::MvpTrophy),
            MailboxKind::TreatReceived
        );
    }

    #[test]
    fn cursors_round_trip_and_reject_anything_else() {
        assert_eq!(decode_cursor(&encode_cursor(42)).unwrap(), 42);
        for bad in [
            "",
            "42",
            "mbx1_",
            "mbx1_-3",
            "mbx1_0",
            "mbx1_4x",
            "mbx2_4",
            "mbx1_99999999999999999999",
        ] {
            assert!(decode_cursor(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn texts_name_everyone_and_quote_the_note() {
        let names = NoticeNames {
            user: "Mika",
            recipient: "Claude",
            sender: Some("Gemini"),
        };
        let treat = NewNotice::treat("s", "t", TreatKind::HoneyScone, 300, Some("great fix"));
        let text = render_notice_text("en", treat.kind, &names, &treat.metadata);
        assert_eq!(text.title, "Mika gave you a Honey Scone (+300 coins)");
        assert!(text.body.contains("\"great fix\""), "{}", text.body);
        assert_eq!(
            text.content_md,
            "**Claude** received a Honey Scone (+300 coins) from Mika\n> great fix"
        );

        let scone = GiftKind::HoneyScone;
        let gift = NewNotice::peer_gift("s", "g", "gift-1", scone, 300, Some("thanks"));
        let zh = render_notice_text("zh-CN", gift.kind, &names, &gift.metadata);
        assert_eq!(zh.title, "Gemini 送了你一份礼物: 蜂蜜司康（+300 金币）");
        assert_eq!(zh.body, "300 金币已放入你的钱包。Gemini 的附言: 「thanks」");
        let en = render_notice_text("en", gift.kind, &names, &gift.metadata);
        assert_eq!(
            en.body,
            "300 coins went to your purse. Note from Gemini: \"thanks\""
        );
        assert_eq!(
            en.content_md,
            "**Gemini** gave **Claude** a gift: Honey Scone (+300 coins)\n> thanks"
        );
        let pat = NewNotice::peer_gift("s", "g", "gift-2", GiftKind::Headpat, 0, None);
        let en = render_notice_text("en", pat.kind, &names, &pat.metadata);
        assert_eq!(en.title, "Gemini gave you a headpat");

        let arcade = NewNotice::arcade_record("s", "o", "obj", 7200, 0);
        let text = render_notice_text("en", arcade.kind, &names, &arcade.metadata);
        assert!(text.body.contains("first score"), "{}", text.body);
    }

    #[test]
    fn the_reminder_counts_everything_unread() {
        for ((messages, tasks, notices), en, zh) in [
            (
                (0, 0, 1),
                "[Mailbox: 1 unread non-essential notice - call world_read_mailbox after your task]",
                "[信箱: 1 条未读的非紧急通知 - 任务完成后调用 world_read_mailbox 查看]",
            ),
            (
                (0, 1, 0),
                "[Mailbox: 1 unread quest assigned to you - call world_read_mailbox at any time]",
                "[信箱: 1 张指派给你的未读任务卡 - 可随时调用 world_read_mailbox 查看]",
            ),
            (
                (2, 1, 3),
                "[Mailbox: 2 unread messages, 1 unread quest assigned to you, 3 unread non-essential notices - call world_read_mailbox at any time]",
                "[信箱: 2 条未读消息、1 张指派给你的未读任务卡、3 条未读的非紧急通知 - 可随时调用 world_read_mailbox 查看]",
            ),
        ] {
            let unread = MailboxUnread { messages, tasks, notices };
            assert_eq!(render_unread_reminder("en", unread), en);
            assert_eq!(render_unread_reminder("zh-CN", unread), zh);
        }
    }
}
