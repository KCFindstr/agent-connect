//! Agent mailbox and Whiteboard notices: delivery, undo retraction, pages, retention, cleanup.

use std::path::Path;

use chrono::{Duration, Utc};

use super::*;
use crate::coins::{GiftKind, GiveTreatRequest, TreatKind};
use crate::mailbox::{MailboxKind, MailboxQuery, NewNotice, MAILBOX_RETENTION_PER_SEAT};

const CLAUDE: &str = "seat-claude-lead";
const GPT: &str = "seat-gpt-lead";
const GEMINI: &str = "seat-gemini-lead";

async fn memory_store() -> SqliteStore {
    let store = SqliteStore::open(Path::new(":memory:"), true)
        .await
        .unwrap();
    store.seed_starter_campus_if_empty().await.unwrap();
    store
}

fn treat(seat_id: &str, treat: TreatKind, note: Option<&str>) -> GiveTreatRequest {
    GiveTreatRequest {
        seat_id: seat_id.into(),
        treat,
        note: note.map(str::to_owned),
    }
}

fn ids_of(posts: &[crate::whiteboard::WhiteboardPost]) -> Vec<String> {
    posts.iter().map(|p| p.post_id.clone()).collect()
}

async fn project_of(store: &SqliteStore, seat: &str) -> String {
    store.get_seat(seat).await.unwrap().project_id
}

async fn notices(store: &SqliteStore, project: &str) -> Vec<crate::whiteboard::WhiteboardPost> {
    store
        .list_whiteboard_posts_for_ui(&project.to_owned(), None, 200)
        .await
        .unwrap()
        .into_iter()
        .filter(|post| post.notice.is_some())
        .collect()
}

#[tokio::test]
async fn assigned_quests_count_as_unread_until_their_owner_reads_them() {
    use crate::mailbox::MailboxUnread;
    use crate::policy::Principal;
    use crate::whiteboard::{UpdateWhiteboardTaskRequest, WhiteboardTaskStatus};

    let store = memory_store().await;
    let owner = CLAUDE.to_owned();
    let unread = |tasks| MailboxUnread { tasks, ..Default::default() };
    let create = |title: &'static str, owner: Option<String>| {
        let store = &store;
        async move {
            store
                .create_whiteboard_task_with_assignee_authorized(
                    &Principal::Desktop,
                    &"proj-starter-guild".to_owned(),
                    title,
                    "Details",
                    owner.as_ref(),
                )
                .await
                .unwrap()
        }
    };
    create("Nobody's", None).await;
    create("Someone else's", Some(GPT.to_owned())).await;
    let task = create("Mine", Some(owner.clone())).await;
    assert_eq!(store.mailbox_unread(&owner).await.unwrap(), unread(1));

    let now = Utc::now();
    let page = store.read_mailbox(&owner, &peek(), now).await.unwrap();
    assert_eq!((page.tasks.len(), page.unread_count), (1, 1));
    let page = store.read_mailbox(&owner, &MailboxQuery::default(), now).await.unwrap();
    assert_eq!(page.tasks[0].task_id, task.task_id);
    assert_eq!(page.tasks[0].description_md, "Details");
    assert_eq!(page.tasks[0].assignee_seen_version, task.version);
    assert_eq!(store.mailbox_unread(&owner).await.unwrap(), unread(0));

    // An edit by the user makes it unread again; a finished quest is not worth a reminder.
    let mut change = UpdateWhiteboardTaskRequest {
        task_id: task.task_id,
        expected_version: task.version,
        title: None,
        description_md: Some("More details".into()),
        status: None,
        claimed_by_seat_id: None,
    };
    let edited = store
        .update_whiteboard_task_authorized(&Principal::Desktop, &change)
        .await
        .unwrap();
    assert_eq!(store.mailbox_unread(&owner).await.unwrap(), unread(1));
    change.expected_version = edited.version;
    change.description_md = None;
    change.status = Some(WhiteboardTaskStatus::Done);
    store
        .update_whiteboard_task_authorized(&Principal::Desktop, &change)
        .await
        .unwrap();
    assert_eq!(store.mailbox_unread(&owner).await.unwrap(), unread(0));
}

fn peek() -> MailboxQuery {
    MailboxQuery {
        unread_only: false,
        mark_read: false,
        ..MailboxQuery::default()
    }
}

async fn count(store: &SqliteStore, sql: &str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .fetch_one(store.pool())
        .await
        .unwrap()
}

#[tokio::test]
async fn treats_and_headpats_post_a_notice_and_a_mailbox_item_without_waking_anyone() {
    let store = memory_store().await;
    let now = Utc::now();
    let project = project_of(&store, CLAUDE).await;
    let since = now.timestamp_millis() - 1;
    let (scone, delivery) = store
        .give_treat_with_notice_authorized(
            &crate::policy::Principal::Desktop,
            &treat(CLAUDE, TreatKind::HoneyScone, Some("great fix")),
            now,
        )
        .await
        .unwrap();
    let delivery = delivery.unwrap();
    assert_eq!(delivery.item.kind, MailboxKind::TreatReceived);
    assert_eq!(delivery.item.metadata["treatKind"], "honey_scone");
    assert_eq!(delivery.item.metadata["coins"], 300);
    assert_eq!(delivery.item.metadata["note"], "great fix");
    assert_eq!(delivery.item.metadata["treatId"], scone.treat_id.as_str());
    assert_eq!(delivery.item.metadata["sourceRef"], scone.treat_id.as_str());
    assert_eq!(delivery.item.project_id.as_deref(), Some(project.as_str()));
    let post = delivery.post.unwrap();
    assert_eq!(
        delivery.item.whiteboard_post_id.as_deref(),
        Some(post.post_id.as_str())
    );
    assert!(
        delivery.item.title.contains("Honey Scone (+300 coins)"),
        "{}",
        delivery.item.title
    );

    store
        .give_treat(
            &treat(CLAUDE, TreatKind::Headpat, None),
            now + Duration::seconds(5),
        )
        .await
        .unwrap();

    let board = notices(&store, &project).await;
    assert_eq!(board.len(), 2);
    let kinds: Vec<_> = board
        .iter()
        .map(|post| post.notice.as_ref().unwrap().kind)
        .collect();
    assert_eq!(
        kinds,
        [MailboxKind::TreatReceived, MailboxKind::HeadpatReceived]
    );
    let first = board[0].notice.as_ref().unwrap();
    assert_eq!(first.recipient_seat_id, CLAUDE);
    assert_eq!(first.metadata["coins"], 300);
    assert!(board
        .iter()
        .all(|post| post.mention_seat_ids.is_empty() && post.author_seat_id.is_none()));

    // Notices never reach `board_read()`, the inbox, the prompt queue or the quiet check.
    let deltas = store
        .read_guild_board_deltas(&project, &GPT.to_owned(), None, 50)
        .await
        .unwrap();
    assert!(deltas.posts.iter().all(|post| post.notice.is_none()));
    assert_eq!(count(&store, "SELECT COUNT(*) FROM agent_inbox").await, 0);
    assert_eq!(count(&store, "SELECT COUNT(*) FROM operations").await, 0);
    assert!(!store
        .project_has_activity_since(&project, CLAUDE, since)
        .await
        .unwrap());
    assert!(!store
        .project_has_activity_since(&project, GPT, since)
        .await
        .unwrap());

    let page = store
        .read_mailbox(&CLAUDE.to_owned(), &peek(), now)
        .await
        .unwrap();
    assert_eq!(page.items.len(), 2);
    assert_eq!(
        page.items[0].kind,
        MailboxKind::HeadpatReceived,
        "newest first"
    );
    assert_eq!(page.unread_count, 2);
}

#[tokio::test]
async fn mint_collections_and_pocket_money_write_no_notice() {
    let store = memory_store().await;
    let now = Utc::now();
    store
        .flush_minted_coins(&[(CLAUDE.into(), 80)], now)
        .await
        .unwrap();
    store.collect_mint_tray(now).await.unwrap();
    assert_eq!(
        store.pay_pocket_money(CLAUDE, now).await.unwrap(),
        Some(200)
    );
    assert_eq!(
        count(&store, "SELECT COUNT(*) FROM agent_mailbox_items").await,
        0
    );
    assert_eq!(
        count(
            &store,
            "SELECT COUNT(*) FROM whiteboard_posts WHERE notice_kind IS NOT NULL"
        )
        .await,
        0
    );
}

#[tokio::test]
async fn undoing_a_treat_retracts_its_notice_and_mailbox_item_only() {
    let store = memory_store().await;
    let now = Utc::now();
    let project = project_of(&store, CLAUDE).await;
    let kept = store
        .give_treat(&treat(CLAUDE, TreatKind::Headpat, None), now)
        .await
        .unwrap();
    let gift = store
        .deliver_notice(
            &NewNotice::peer_gift(CLAUDE, GPT, "gift-1", GiftKind::Snack, 0, None),
            now,
        )
        .await
        .unwrap()
        .unwrap();
    let (scone, scone_notice) = store
        .give_treat_with_notice_authorized(
            &crate::policy::Principal::Desktop,
            &treat(CLAUDE, TreatKind::HoneyScone, None),
            now,
        )
        .await
        .unwrap();
    let scone_seq = scone_notice.unwrap().post.unwrap().seq;
    let (_, retraction) = store
        .undo_treat_with_retraction_authorized(
            &crate::policy::Principal::Desktop,
            &scone.treat_id,
            now + Duration::seconds(10),
        )
        .await
        .unwrap();
    assert_eq!(retraction.project_ids, [project.clone()]);
    assert_eq!(retraction.seat_ids, [CLAUDE.to_owned()]);
    assert_eq!(
        (retraction.post_ids.len(), retraction.item_ids.len()),
        (1, 1)
    );

    // The headpat and the gift stay.
    let left = store
        .read_mailbox(&CLAUDE.to_owned(), &peek(), now)
        .await
        .unwrap();
    let kinds: Vec<_> = left.items.iter().map(|item| item.kind).collect();
    assert_eq!(
        kinds,
        [MailboxKind::PeerGiftReceived, MailboxKind::HeadpatReceived]
    );
    assert_eq!(left.items[1].metadata["treatId"], kept.treat_id.as_str());
    let board = notices(&store, &project).await;
    assert_eq!(board.len(), 2);
    assert!(board
        .iter()
        .any(|post| Some(&post.post_id) == gift.post.as_ref().map(|p| &p.post_id)));

    // A later post never reuses the retracted (newest) seq.
    let next = store
        .deliver_notice(
            &NewNotice::arcade_record(CLAUDE, "o-2", "obj-arcade", 10, 0),
            now,
        )
        .await
        .unwrap()
        .unwrap();
    assert!(next.post.unwrap().seq > scone_seq);
}

#[tokio::test]
async fn gifts_and_arcade_records_carry_their_metadata() {
    let store = memory_store().await;
    let now = Utc::now();
    let gift = store
        .deliver_notice(
            &NewNotice::peer_gift(CLAUDE, GPT, "gift-1", GiftKind::Snack, 0, None),
            now,
        )
        .await
        .unwrap()
        .unwrap();
    let sender = store.get_seat(GPT).await.unwrap().display_name;
    assert_eq!(gift.item.metadata["senderSeatId"], GPT);
    assert_eq!(gift.item.metadata["senderName"], sender.as_str());
    assert_eq!(gift.item.metadata["giftKind"], "snack");
    assert!(gift.item.title.starts_with(&sender), "{}", gift.item.title);
    let post_notice = gift.post.unwrap().notice.unwrap();
    assert_eq!(post_notice.metadata["senderName"], sender.as_str());

    let record = store
        .deliver_notice(
            &NewNotice::arcade_record(GEMINI, "outing-2", "obj-arcade", 7200, 6800),
            now,
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(record.item.metadata["score"], 7200);
    assert_eq!(record.item.metadata["previousBest"], 6800);
    assert!(record.item.body.contains("6800"), "{}", record.item.body);

    assert!(store
        .deliver_notice(
            &NewNotice::arcade_record("seat-gone", "o", "obj", 1, 0),
            now
        )
        .await
        .unwrap()
        .is_none());
}

#[tokio::test]
async fn pages_are_stable_filtered_seat_scoped_and_mark_only_what_they_return() {
    let store = memory_store().await;
    let now = Utc::now();
    // Seven items with one shared timestamp: the cursor still pages without gaps or repeats.
    for i in 0..5 {
        store
            .deliver_notice(
                &NewNotice::arcade_record(CLAUDE, &format!("o-{i}"), "arc", 100 + i, 0),
                now,
            )
            .await
            .unwrap();
    }
    for i in 0..2 {
        store
            .deliver_notice(
                &NewNotice::peer_gift(CLAUDE, GPT, &format!("g-{i}"), GiftKind::Snack, 0, None),
                now,
            )
            .await
            .unwrap();
    }
    store
        .deliver_notice(
            &NewNotice::peer_gift(GPT, CLAUDE, "g-other", GiftKind::Snack, 0, None),
            now,
        )
        .await
        .unwrap();
    let claude = CLAUDE.to_owned();

    // Peeking pages through everything and changes nothing.
    let mut seen = Vec::new();
    let mut cursor = None;
    loop {
        let page = store
            .read_mailbox(
                &claude,
                &MailboxQuery {
                    limit: 3,
                    before_seq: cursor,
                    ..peek()
                },
                now,
            )
            .await
            .unwrap();
        assert_eq!(page.total_matching, 7);
        assert_eq!(page.unread_count, 7);
        seen.extend(page.items.iter().map(|item| item.id.clone()));
        assert_eq!(page.has_more, page.next_cursor.is_some());
        match page.next_cursor {
            Some(next) => cursor = Some(crate::mailbox::decode_cursor(&next).unwrap()),
            None => break,
        }
    }
    assert_eq!(seen.len(), 7);
    let mut unique = seen.clone();
    unique.sort();
    unique.dedup();
    assert_eq!(unique.len(), 7, "no repeats across pages");

    // Kind filter and limit clamping.
    let gifts = store
        .read_mailbox(
            &claude,
            &MailboxQuery {
                kind: Some(MailboxKind::PeerGiftReceived),
                ..peek()
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!((gifts.items.len(), gifts.total_matching), (2, 2));
    assert!(gifts
        .items
        .iter()
        .all(|item| item.kind == MailboxKind::PeerGiftReceived));
    let one = store
        .read_mailbox(&claude, &MailboxQuery { limit: 0, ..peek() }, now)
        .await
        .unwrap();
    assert_eq!((one.items.len(), one.has_more), (1, true));
    let all = store
        .read_mailbox(
            &claude,
            &MailboxQuery {
                limit: 500,
                ..peek()
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!((all.items.len(), all.has_more), (7, false));

    // Reading unread items marks exactly the returned page.
    let first = store
        .read_mailbox(
            &claude,
            &MailboxQuery {
                limit: 3,
                ..MailboxQuery::default()
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!(first.items.len(), 3);
    assert!(first
        .items
        .iter()
        .all(|item| item.unread && item.read_at.is_some()));
    assert_eq!((first.unread_count, first.total_matching), (4, 7));
    let rest = store
        .read_mailbox(&claude, &MailboxQuery::default(), now)
        .await
        .unwrap();
    assert_eq!(
        (rest.items.len(), rest.unread_count, rest.total_matching),
        (4, 0, 4)
    );
    assert!(rest
        .items
        .iter()
        .all(|item| !first.items.iter().any(|f| f.id == item.id)));
    let again = store
        .read_mailbox(
            &claude,
            &MailboxQuery {
                unread_only: false,
                ..MailboxQuery::default()
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!(again.total_matching, 7);
    assert!(again
        .items
        .iter()
        .all(|item| !item.unread && item.read_at.is_some()));

    // The other seat's item stays its own, and unread.
    assert_eq!(
        store.mailbox_unread(&GPT.to_owned()).await.unwrap().total(),
        1
    );
    assert_eq!(store.mailbox_unread(&claude).await.unwrap().total(), 0);
}

#[tokio::test]
async fn retention_keeps_each_seats_newest_items_and_seat_deletion_clears_the_mailbox() {
    let store = memory_store().await;
    let now = Utc::now();
    let extra = 3;
    for i in 0..MAILBOX_RETENTION_PER_SEAT + extra {
        store
            .deliver_notice(
                &NewNotice::arcade_record(CLAUDE, &format!("o-{i}"), "arc", i, 0),
                now,
            )
            .await
            .unwrap();
    }
    store
        .deliver_notice(
            &NewNotice::peer_gift(GPT, CLAUDE, "g", GiftKind::Snack, 0, None),
            now,
        )
        .await
        .unwrap();
    let claude = CLAUDE.to_owned();
    assert_eq!(
        store.mailbox_unread(&claude).await.unwrap().total(),
        MAILBOX_RETENTION_PER_SEAT
    );
    let oldest = store
        .read_mailbox(
            &claude,
            &MailboxQuery {
                limit: 50,
                ..peek()
            },
            now,
        )
        .await
        .unwrap();
    assert_eq!(
        oldest.items[0].metadata["score"],
        MAILBOX_RETENTION_PER_SEAT + extra - 1
    );
    let min_score: i64 = sqlx::query_scalar(
        "SELECT MIN(json_extract(metadata_json, '$.score')) FROM agent_mailbox_items WHERE seat_id = ?",
    )
    .bind(CLAUDE)
    .fetch_one(store.pool())
    .await
    .unwrap();
    assert_eq!(min_score, extra, "the oldest items went first");

    sqlx::query("UPDATE projects SET coordinator_seat_id = NULL WHERE coordinator_seat_id = ?")
        .bind(CLAUDE)
        .execute(store.pool())
        .await
        .unwrap();
    sqlx::query("DELETE FROM seat_instances WHERE seat_id = ?")
        .bind(CLAUDE)
        .execute(store.pool())
        .await
        .unwrap();
    assert_eq!(store.mailbox_unread(&claude).await.unwrap().total(), 0);
    assert_eq!(
        store.mailbox_unread(&GPT.to_owned()).await.unwrap().total(),
        1
    );
}

#[tokio::test]
async fn seat_scoped_viewers_see_only_their_own_notices_before_the_page_is_cut() {
    let store = memory_store().await;
    let now = Utc::now();
    let project = project_of(&store, CLAUDE).await;
    // GPT joins Claude's pod, so both seats' notices land on one board.
    sqlx::query("UPDATE seat_instances SET project_id = ? WHERE seat_id = ?")
        .bind(&project)
        .bind(GPT)
        .execute(store.pool())
        .await
        .unwrap();
    let plain = store
        .post_guild_message(&project, None, "You", "plain board post", &[], None)
        .await
        .unwrap();
    let mut ids = Vec::new();
    for (seat, note) in [(CLAUDE, "alpha-note"), (GPT, "beta-note")] {
        let (_, delivery) = store
            .give_treat_with_notice_authorized(
                &crate::policy::Principal::Desktop,
                &treat(seat, TreatKind::HoneyScone, Some(note)),
                now,
            )
            .await
            .unwrap();
        ids.push(delivery.unwrap().post.unwrap().post_id);
    }
    let gift = store
        .deliver_notice(
            &NewNotice::peer_gift(CLAUDE, GPT, "gift-1", GiftKind::Snack, 0, None),
            now,
        )
        .await
        .unwrap()
        .unwrap();
    ids.push(gift.post.unwrap().post_id);
    let [alpha, beta, gift] = <[String; 3]>::try_from(ids).unwrap();

    let claude: Vec<crate::ids::SeatId> = vec![CLAUDE.into()];
    let gpt: Vec<crate::ids::SeatId> = vec![GPT.into()];
    let gemini: Vec<crate::ids::SeatId> = vec![GEMINI.into()];

    // Filtering happens before the cut: the two newest rows for Claude are alpha and the gift,
    // not the gift alone with beta dropped after the fact.
    let page = store
        .list_whiteboard_posts_page_for(&project, None, None, 2, Some(&claude))
        .await
        .unwrap();
    assert_eq!(ids_of(&page.items), [alpha.clone(), gift.clone()]);
    assert!(page.has_more);
    let rest = store
        .list_whiteboard_posts_page_for(&project, None, page.next_before_seq, 200, Some(&claude))
        .await
        .unwrap();
    assert!(!ids_of(&rest.items).contains(&beta));
    assert!(ids_of(&rest.items).contains(&plain.post_id));
    assert!(!rest.has_more);

    // The gift sender sees the gift and their own treat; an outsider sees no notice at all.
    let snapshot = |seats: Option<Vec<crate::ids::SeatId>>| {
        let store = &store;
        let project = &project;
        async move {
            store
                .list_whiteboard_posts_for_ui_for(project, None, 200, seats.as_deref())
                .await
                .unwrap()
        }
    };
    let seen = ids_of(&snapshot(Some(gpt)).await);
    assert!(seen.contains(&gift) && seen.contains(&beta) && !seen.contains(&alpha));
    let seen = snapshot(Some(gemini)).await;
    assert!(seen.iter().all(|p| p.notice.is_none()));
    assert!(ids_of(&seen).contains(&plain.post_id));
    let seen = ids_of(&snapshot(None).await);
    assert!([&alpha, &beta, &gift, &plain.post_id]
        .iter()
        .all(|id| seen.contains(id)));

    // History search follows the same rule for a seat-scoped device.
    store
        .enroll_device(
            &"mailbox-scope".into(),
            "Mailbox fixture",
            &["companion:read".into(), format!("seat:{CLAUDE}")],
        )
        .await
        .unwrap();
    let device = crate::policy::Principal::RemoteDevice {
        device_id: "mailbox-scope".into(),
        scopes: vec!["companion:read".into()],
    };
    let search = |needle: &str| crate::history::SearchQuery {
        query: needle.into(),
        kinds: Some(vec![crate::history::SearchKind::Whiteboard]),
        ..Default::default()
    };
    let hits = store
        .search_history(&device, &search("alpha-note"))
        .await
        .unwrap();
    assert_eq!(hits.items.len(), 1);
    assert_eq!(hits.items[0].id, alpha);
    let hits = store
        .search_history(&device, &search("beta-note"))
        .await
        .unwrap();
    assert!(
        hits.items.is_empty(),
        "another seat's note leaked into search"
    );
    let hits = store
        .search_history(&crate::policy::Principal::Desktop, &search("beta-note"))
        .await
        .unwrap();
    assert_eq!(hits.items.len(), 1);
}

#[tokio::test]
async fn arcade_records_need_a_strictly_new_best_and_vanish_with_a_failed_write() {
    use crate::coins::ArcadePlayStyle;
    let store = memory_store().await;
    let now = Utc::now();
    let play = |seat: &'static str, score: i64| {
        let store = &store;
        async move {
            store
                .record_arcade_match(
                    "obj-arcade",
                    seat,
                    "outing",
                    score,
                    ArcadePlayStyle::Steady,
                    true,
                    now,
                )
                .await
        }
    };
    let arcade_notices =
        "SELECT COUNT(*) FROM whiteboard_posts WHERE notice_kind = 'arcade_record'";

    let first = play(CLAUDE, 500).await.unwrap();
    assert!(first.new_best && first.previous_best == 0 && first.notice.is_some());

    let tie = play(GPT, 500).await.unwrap();
    assert!(
        !tie.new_best && tie.notice.is_none(),
        "a tie is not a record"
    );
    assert_eq!(count(&store, arcade_notices).await, 1);

    let higher = play(GPT, 501).await.unwrap();
    let item = higher.notice.unwrap().item;
    assert_eq!(item.metadata["score"], 501);
    assert_eq!(item.metadata["previousBest"], 500);
    assert_eq!(count(&store, arcade_notices).await, 2);

    // A failed notice write rolls the score back with it.
    sqlx::query("DROP TABLE agent_mailbox_items")
        .execute(store.pool())
        .await
        .unwrap();
    assert!(play(GEMINI, 9000).await.is_err());
    assert_eq!(store.arcade_best("obj-arcade").await.unwrap(), 501);
    assert_eq!(count(&store, arcade_notices).await, 2);
}

#[tokio::test]
async fn retraction_lookups_use_their_indexes() {
    let store = memory_store().await;
    let plan = |sql: String| {
        let store = &store;
        async move {
            let rows: Vec<(i64, i64, i64, String)> =
                sqlx::query_as(sqlx::AssertSqlSafe(format!("EXPLAIN QUERY PLAN {sql}")))
                    .bind("[\"treat_received\"]")
                    .bind("treat-1")
                    .fetch_all(store.pool())
                    .await
                    .unwrap();
            rows.into_iter()
                .map(|row| row.3)
                .collect::<Vec<_>>()
                .join("\n")
        }
    };
    let posts = plan(super::mailbox::RETRACT_POSTS_SQL.to_owned()).await;
    assert!(
        posts.contains("idx_whiteboard_posts_notice_source"),
        "{posts}"
    );
    let unlink =
        plan("SELECT 1 FROM agent_mailbox_items WHERE whiteboard_post_id = ?2".into()).await;
    assert!(unlink.contains("idx_agent_mailbox_post"), "{unlink}");
}
