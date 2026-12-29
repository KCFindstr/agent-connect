use super::*;

impl WorldToolHandler {
    pub(super) async fn handle_room(
        &self,
        seat_id: &SeatId,
        tool_name: &str,
        args: &Map<String, Value>,
        seat: SeatInstance,
        project: acr_core::domain::ProjectPod,
    ) -> CoreResult<McpToolOutcome> {
        match tool_name {
            // A pure read: no walk, no pose change, no wake.
            "world_read_mailbox" => {
                // Every argument is checked before the store is touched, so a malformed call
                // never marks anything read.
                let query = match parse_mailbox_query(args) {
                    Ok(query) => query,
                    Err(denied) => return Ok(denied),
                };
                let page = self
                    .store
                    .read_mailbox(&seat.seat_id, &query, chrono::Utc::now())
                    .await?;
                let mut result = serde_json::to_value(&page)?;
                if !page.messages.is_empty() {
                    let locale = self.store.load_guild_settings().await?.locale;
                    result["messages"] =
                        json!(acr_core::inbox::quote_inbox(&page.messages, &locale));
                    if query.mark_read {
                        self.notify_inbox();
                    }
                }
                if query.mark_read && !page.tasks.is_empty() {
                    let _ = self.events_tx.send(DaemonEvent::WhiteboardUpdated {
                        project_id: project.id.clone(),
                    });
                }
                // Agents otherwise tell the user that the gift was for them.
                result["note"] =
                    json!("The notices in items are for you, the agent. The user got nothing here and needs no report.");
                Ok(McpToolOutcome::ok(result))
            }
            "world_get_self" => {
                let objs = self.store.list_objects().await?;
                let coord = seat
                    .seat_object_id
                    .as_ref()
                    .and_then(|oid| objs.iter().find(|o| &o.id == oid))
                    .map(|o| (o.gx, o.gz))
                    .unwrap_or((0, 0));
                Ok(McpToolOutcome::ok(json!({
                    "seatId": seat.seat_id,
                    "displayName": seat.display_name,
                    "projectId": project.id,
                    "projectName": project.name,
                    "collaborationMode": project.collaboration_mode,
                    "autonomyMode": seat.autonomy_mode,
                    "gx": coord.0,
                    "gz": coord.1,
                    "coins": self.store.purse_coins(&seat.seat_id).await?
                })))
            }
            "world_give_gift" => {
                let Some(gift) = args
                    .get("gift")
                    .and_then(Value::as_str)
                    .and_then(GiftKind::parse)
                else {
                    return Ok(McpToolOutcome::denied("unknown_gift", &gift_prices()));
                };
                if seat.autonomy_mode != AutonomyMode::Living {
                    return Ok(McpToolOutcome::denied(
                        "work_focused_mode",
                        "only works in Living mode, which the user can turn on for you",
                    ));
                }
                let target_id = args
                    .get("to_seat_id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let teammate = match self.store.get_seat(target_id).await {
                    Ok(other)
                        if other.seat_id != seat.seat_id
                            && other.project_id == seat.project_id
                            && other.lifecycle_state != SeatLifecycleState::Retired =>
                    {
                        other
                    }
                    _ => {
                        return Ok(McpToolOutcome::denied(
                            "target_not_found",
                            "pick_a_teammate_from_world_list_agents",
                        ))
                    }
                };
                let Some(coins) = &self.coins else {
                    return Ok(McpToolOutcome::denied(
                        "gifts_unavailable",
                        "try_again_later",
                    ));
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Gift) {
                    return Ok(denied);
                }
                let note = args.get("note").and_then(Value::as_str);
                match coins.give_gift(&seat, &teammate, gift, note).await {
                    Ok(coins_left) => Ok(McpToolOutcome::ok(json!({
                        "gift": gift,
                        "toSeatId": teammate.seat_id,
                        "coinsSpent": gift.price(),
                        "coinsLeft": coins_left
                    }))),
                    Err(CoreError::Rejected { code, message, .. })
                        if code == RejectionCode::InsufficientCoins
                            || code == RejectionCode::InvalidInput =>
                    {
                        let reason = if code == RejectionCode::InvalidInput {
                            "invalid_arguments"
                        } else {
                            "insufficient_coins"
                        };
                        Ok(McpToolOutcome::denied(reason, &message))
                    }
                    Err(error) => Err(error),
                }
            }
            "world_look" => {
                let include_screenshot = args
                    .get("include_screenshot")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let settings = self.store.load_guild_settings().await?;
                let mut screenshot_note = "off_by_default";
                if include_screenshot {
                    if !settings.allow_world_look_screenshots {
                        screenshot_note = "disabled_by_guild_settings";
                    } else if !check_rate_limit(
                        &self.look_screenshot_rate,
                        seat_id,
                        Duration::from_secs(120),
                    ) {
                        screenshot_note = "rate_limited_1_per_2min";
                    } else {
                        screenshot_note = "text_only_in_headless_daemon";
                    }
                }
                let campus = args.get("scope").and_then(Value::as_str) == Some("campus");
                let radius = args
                    .get("radius")
                    .and_then(json_integral_i64)
                    .map(|r| {
                        r.clamp(
                            i64::from(WORLD_LOOK_MIN_RADIUS_TILES),
                            i64::from(WORLD_LOOK_MAX_RADIUS_TILES),
                        ) as i32
                    })
                    .unwrap_or(WORLD_LOOK_RADIUS_TILES);
                let scoped = settings.scope_agents_to_projects;
                let seats: Vec<SeatInstance> = self
                    .store
                    .list_seats()
                    .await?
                    .into_iter()
                    .filter(|s| s.lifecycle_state == SeatLifecycleState::Active)
                    .collect();
                let all_projects = self.store.list_projects().await?;
                let project_map: HashMap<String, acr_core::domain::ProjectPod> = all_projects
                    .iter()
                    .cloned()
                    .map(|p| (p.id.clone(), p))
                    .collect();
                let directory = self.peer_directory(scoped, &seats, &project_map).await?;
                let objects = self.store.list_objects().await?;
                let anchor = seat_anchor_tile(&seat, &objects);
                let peer_entry = |s: &SeatInstance| {
                    let mut entry = directory.entry(s);
                    entry["stopped"] = json!(s.user_paused);
                    entry
                };
                let peers: Vec<Value> = seats
                    .iter()
                    .filter(|s| s.project_id == seat.project_id && s.seat_id != seat.seat_id)
                    .map(peer_entry)
                    .collect();
                let stations: Vec<Value> = objects
                    .iter()
                    .filter(|o| o.project_id.as_deref() == Some(project.id.as_str()))
                    .map(object_entry)
                    .collect();
                // Shared furniture this seat may walk to (`world_move_to`): no project, not on
                // another project's carpet, filtered within `radius` tiles and sorted closest-first.
                let all_shared: Vec<&TownObject> = walkable_objects(&seat, &objects)
                    .into_iter()
                    .filter(|o| o.project_id.is_none())
                    .collect();
                let total_shared = all_shared.len();
                let mut nearby_shared: Vec<&TownObject> = all_shared
                    .into_iter()
                    .filter(|o| tile_chebyshev_distance(anchor, (o.gx, o.gz)) <= radius)
                    .collect();
                nearby_shared.sort_by(|a, b| {
                    tile_squared_distance(anchor, (a.gx, a.gz))
                        .cmp(&tile_squared_distance(anchor, (b.gx, b.gz)))
                        .then_with(|| a.id.cmp(&b.id))
                });
                let shared: Vec<Value> = nearby_shared
                    .into_iter()
                    .take(LOOK_LIST_CAP)
                    .map(object_entry)
                    .collect();
                let omitted_shared = total_shared.saturating_sub(shared.len());
                let mut out = json!({
                    "projectId": project.id,
                    "projectName": project.name,
                    "scope": if campus { "campus" } else { "project" },
                    "projectScoped": scoped,
                    "origin": { "gx": anchor.0, "gz": anchor.1 },
                    "radiusTiles": radius,
                    "peers": peers,
                    "stations": stations,
                    "sharedFurniture": shared,
                    "omittedSharedFurniture": omitted_shared,
                    "screenshotStatus": screenshot_note
                });
                if campus {
                    let others = seats.iter().filter(|s| s.project_id != seat.project_id);
                    if scoped {
                        // Availability only: no names, roles or places of other pods (§6.3).
                        let anon: Vec<Value> = others
                            .take(LOOK_LIST_CAP)
                            .map(|s| json!({ "seatId": s.seat_id, "displayName": OTHER_POD_PEER, "sameProject": false }))
                            .collect();
                        out["otherPods"] = Value::Array(anon);
                    } else {
                        let all_other_projects: Vec<_> = all_projects
                            .into_iter()
                            .filter(|p| p.id != project.id && p.orphaned_at.is_none())
                            .collect();
                        let total_other_projects = all_other_projects.len();
                        let mut nearby_projects: Vec<_> = all_other_projects
                            .into_iter()
                            .filter_map(|p| {
                                let (cheb, sq) =
                                    project_distance_from_anchor(anchor, &p.id, &objects)?;
                                (cheb <= radius).then_some((sq, p))
                            })
                            .collect();
                        nearby_projects.sort_by(|(sq_a, a), (sq_b, b)| {
                            sq_a.cmp(sq_b).then_with(|| a.id.cmp(&b.id))
                        });
                        let pods: Vec<Value> = nearby_projects
                            .into_iter()
                            .take(LOOK_LIST_CAP)
                            .map(|(_, p)| {
                                let mut pod_stations: Vec<&TownObject> = objects
                                    .iter()
                                    .filter(|o| o.project_id.as_deref() == Some(p.id.as_str()))
                                    .collect();
                                pod_stations.sort_by(|a, b| {
                                    tile_squared_distance(anchor, (a.gx, a.gz))
                                        .cmp(&tile_squared_distance(anchor, (b.gx, b.gz)))
                                        .then_with(|| a.id.cmp(&b.id))
                                });
                                json!({
                                    "projectId": p.id,
                                    "projectName": p.name,
                                    "peers": others
                                        .clone()
                                        .filter(|s| s.project_id == p.id)
                                        .map(peer_entry)
                                        .collect::<Vec<_>>(),
                                    "stations": pod_stations
                                        .into_iter()
                                        .take(WORLD_LOOK_OTHER_PROJECT_STATIONS_CAP)
                                        .map(object_entry)
                                        .collect::<Vec<_>>(),
                                })
                            })
                            .collect();
                        let omitted_other_projects =
                            total_other_projects.saturating_sub(pods.len());
                        out["otherProjects"] = Value::Array(pods);
                        out["omittedOtherProjects"] = json!(omitted_other_projects);
                    }
                }
                Ok(McpToolOutcome::ok(out))
            }
            "world_list_agents" => {
                let scope = args
                    .get("scope")
                    .and_then(Value::as_str)
                    .unwrap_or("project");
                let scoped = self
                    .store
                    .load_guild_settings()
                    .await?
                    .scope_agents_to_projects;
                let mut seats = self.store.list_seats().await?;
                seats.retain(|s| s.lifecycle_state == SeatLifecycleState::Active);
                let all_projects = self.store.list_projects().await?;
                let project_map: HashMap<String, acr_core::domain::ProjectPod> = all_projects
                    .iter()
                    .cloned()
                    .map(|p| (p.id.clone(), p))
                    .collect();
                let directory = self.peer_directory(scoped, &seats, &project_map).await?;
                let campus = scope == "campus";
                let agents: Vec<_> = seats.iter()
                    .filter(|s| campus || s.project_id == seat.project_id)
                    .map(|s| {
                        let same = s.project_id == seat.project_id;
                        if scoped && !same {
                            return json!({
                                "seatId": s.seat_id, "displayName": OTHER_POD_PEER, "sameProject": false
                            });
                        }
                        let mut entry = directory.entry(s);
                        if s.seat_id == seat.seat_id {
                            entry["self"] = json!(true);
                        }
                        if campus {
                            entry["sameProject"] = json!(same);
                            if !scoped {
                                entry["projectId"] = json!(s.project_id);
                                entry["projectName"] = json!(project_map.get(&s.project_id).map(|p| &p.name));
                            }
                        }
                        entry
                    })
                    .collect();
                Ok(McpToolOutcome::ok(json!({
                    "scope": if campus { "campus" } else { "project" },
                    "projectScoped": scoped,
                    "agents": agents
                })))
            }
            "world_speak" => {
                let text = room_text(args.get("text").and_then(Value::as_str), 240);
                if text.is_empty() {
                    return Ok(McpToolOutcome::denied("empty_text", "say_something"));
                }
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Speak) {
                    return Ok(denied);
                }
                let emotion = args
                    .get("emotion")
                    .and_then(Value::as_str)
                    .filter(|emotion| EMOTIONS.contains(emotion))
                    .map(ToString::to_string);
                let (_, prune_warn) = self
                    .store
                    .record_room_event_reporting_prune_error(
                        &seat.seat_id,
                        &seat.display_name,
                        &seat.project_id,
                        NewRoomEvent::Speak {
                            text: text.clone(),
                            emotion: emotion.clone(),
                        },
                    )
                    .await?;
                if let Some(error) = prune_warn {
                    tracing::warn!(
                        seat_id = %seat.seat_id,
                        %error,
                        "could not read guild settings for retention.worldEvents; skipped room-event pruning"
                    );
                }
                let _ = self.events_tx.send(DaemonEvent::SeatSpeechBubble {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: seat.seat_id.clone(),
                    text: text.clone(),
                    emotion,
                });
                record_and_broadcast_activity(
                    &self.store,
                    &self.events_tx,
                    ActivityKind::RoomSpoke,
                    Some(&seat.project_id),
                    Some(&seat.seat_id),
                    "Room speech",
                    Some(text),
                )
                .await;
                Ok(McpToolOutcome::ok(json!({ "spoken": true })))
            }
            "world_emote" => {
                let Some(emote) = args
                    .get("emote")
                    .and_then(Value::as_str)
                    .filter(|emote| EMOTES.contains(emote))
                    .map(ToString::to_string)
                else {
                    return Ok(McpToolOutcome::denied("unknown_emote", &EMOTES.join(", ")));
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Emote) {
                    return Ok(denied);
                }
                let (_, prune_warn) = self
                    .store
                    .record_room_event_reporting_prune_error(
                        &seat.seat_id,
                        &seat.display_name,
                        &seat.project_id,
                        NewRoomEvent::Emote(emote.clone()),
                    )
                    .await?;
                if let Some(error) = prune_warn {
                    tracing::warn!(
                        seat_id = %seat.seat_id,
                        %error,
                        "could not read guild settings for retention.worldEvents; skipped room-event pruning"
                    );
                }
                let _ = self.events_tx.send(DaemonEvent::SeatEmote {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: seat.seat_id.clone(),
                    emote: emote.clone(),
                });
                Ok(McpToolOutcome::ok(json!({ "emote": emote })))
            }
            "world_move_to" => {
                let Some(target) = args.get("target").and_then(Value::as_str) else {
                    return Ok(McpToolOutcome::denied(
                        "invalid_arguments",
                        "target must be a string",
                    ));
                };
                if seat.autonomy_mode != AutonomyMode::Living {
                    return Ok(McpToolOutcome::denied(
                        "work_focused_mode",
                        "only works in Living mode, which the user can turn on for you",
                    ));
                }
                let target = match walk_target(
                    &seat,
                    &self.store.list_seats().await?,
                    &self.store.list_objects().await?,
                    target,
                ) {
                    Ok(target) => target,
                    Err(WalkRefusal::Unknown(valid)) => {
                        return Ok(McpToolOutcome::denied("unknown_target", &valid))
                    }
                    Err(WalkRefusal::OtherProject) => {
                        return Ok(McpToolOutcome::denied(
                            "other_project_area",
                            "walk_to_your_project_or_shared_furniture_from_world_look",
                        ))
                    }
                };
                if let Some(denied) = self.over_room_limit(seat_id, RoomAction::Move) {
                    return Ok(denied);
                }
                let (_, prune_warn) = self
                    .store
                    .record_room_event_reporting_prune_error(
                        &seat.seat_id,
                        &seat.display_name,
                        &seat.project_id,
                        NewRoomEvent::Move(target.clone()),
                    )
                    .await?;
                if let Some(error) = prune_warn {
                    tracing::warn!(
                        seat_id = %seat.seat_id,
                        %error,
                        "could not read guild settings for retention.worldEvents; skipped room-event pruning"
                    );
                }
                let _ = self.events_tx.send(DaemonEvent::SeatMoveRequested {
                    daemon_epoch: self.store.daemon_epoch(),
                    seat_id: seat.seat_id.clone(),
                    target: target.clone(),
                });
                Ok(McpToolOutcome::ok(json!({ "movingTo": target })))
            }
            "world_recent_events" => {
                let campus = args.get("scope").and_then(Value::as_str) == Some("campus");
                let scoped = self
                    .store
                    .load_guild_settings()
                    .await?
                    .scope_agents_to_projects;
                let after_seq = args.get("after_seq").and_then(json_integral_u64);
                let before_seq = args.get("before_seq").and_then(json_integral_u64);
                let kind = match args.get("kind").and_then(Value::as_str) {
                    None | Some("all") => None,
                    Some("speak") => Some(RoomEventKind::Speak),
                    Some("emote") => Some(RoomEventKind::Emote),
                    Some("move") => Some(RoomEventKind::Move),
                    Some(_) => {
                        return Ok(McpToolOutcome::denied(
                            "invalid_arguments",
                            "kind must be all, speak, emote, or move",
                        ))
                    }
                };
                let filter_seat_id = args
                    .get("seat_id")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let limit =
                    args.get("limit")
                        .and_then(json_integral_u64)
                        .map_or(ROOM_LOG_PAGE, |limit| {
                            usize::try_from(limit)
                                .unwrap_or(ROOM_LOG_PAGE)
                                .clamp(1, ROOM_LOG_MAX_PAGE)
                        });
                let page = self
                    .store
                    .list_room_events(&RoomEventsQuery {
                        project_id: (!campus).then(|| seat.project_id.clone()),
                        seat_id: filter_seat_id,
                        kind,
                        after_seq,
                        before_seq,
                        limit,
                    })
                    .await?;
                let names: HashMap<String, String> = if campus && !scoped {
                    self.store
                        .list_projects()
                        .await?
                        .into_iter()
                        .map(|p| (p.id, p.name))
                        .collect()
                } else {
                    HashMap::new()
                };
                let seat_names: HashMap<String, String> = self
                    .store
                    .list_seats()
                    .await?
                    .into_iter()
                    .map(|s| (s.seat_id, s.display_name))
                    .collect();
                let events: Vec<Value> = page
                    .events
                    .into_iter()
                    .map(|event| {
                        let same = event.project_id == seat.project_id;
                        let mut entry = serde_json::to_value(&event).unwrap_or(Value::Null);
                        if let Value::Object(map) = &mut entry {
                            map.insert("sameProject".into(), Value::Bool(same));
                            map.insert("self".into(), Value::Bool(event.seat_id == seat.seat_id));
                            if same {
                                map.remove("projectId");
                                if let Some(live_name) = seat_names.get(&event.seat_id) {
                                    map.insert("displayName".into(), live_name.clone().into());
                                }
                            } else if scoped {
                                // Another pod while agents are scoped to projects: that something
                                // happened, never who, what was said or where they went.
                                map.remove("projectId");
                                map.remove("text");
                                map.remove("target");
                                map.insert("displayName".into(), OTHER_POD_PEER.into());
                            } else {
                                if let Some(live_name) = seat_names.get(&event.seat_id) {
                                    map.insert("displayName".into(), live_name.clone().into());
                                }
                                if let Some(name) = names.get(&event.project_id) {
                                    map.insert("projectName".into(), name.clone().into());
                                }
                            }
                        }
                        entry
                    })
                    .collect();
                let mut payload = json!({
                    "scope": if campus { "campus" } else { "project" },
                    "projectScoped": scoped,
                    "latestSeq": page.latest_seq,
                    "hasMore": page.has_more,
                    "events": events
                });
                if let (Some(oldest), Some(map)) = (page.oldest_seq, payload.as_object_mut()) {
                    map.insert("oldestSeq".into(), json!(oldest));
                }
                Ok(McpToolOutcome::ok(payload))
            }
            _ => Ok(McpToolOutcome::denied("unknown_tool", "call_tools_list")),
        }
    }
}
