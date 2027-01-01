//! A Cloud parent and its children in sandboxes of their own reach each other through the website, so `tell`,
//! `stop`, `archive` and turn reports work while the user's Mac is off (ADR 0259). The website checks the link in its
//! own records, wakes the other sandbox and calls its `/relay`. This Core keeps each turn report until the website
//! takes it, and stays awake for it.
use super::{
    Local, Manager, Session, SessionState,
    children::{
        NOTICE_REPLY_CHARS, changed_or_due, notice, notice_ids, steered, taken_before, untold,
        wait_until,
    },
    history::ApiError,
    thread::{
        Failure, NO_PARENT, archive_under, beside, compact_note, deliver, fail, random_key, record,
        retire, revive, session_failure, start_error, starting, website_failure,
    },
};
use axum::{
    Json, Router,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};

/// Since when reports have failed. After `GIVE_UP_AWAKE`, the sandbox may sleep; the next wake retries them.
static FAILING_SINCE: Mutex<Option<Instant>> = Mutex::new(None);
/// The same for a thread's own reports to the website (#237).
static THREAD_FAILING_SINCE: Mutex<Option<Instant>> = Mutex::new(None);
const GIVE_UP_AWAKE: Duration = Duration::from_secs(30 * 60);
/// The child starts a task drives right now, by session and request ID, so each has one.
pub(super) static DRIVING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);
/// The spawns still waiting for their child's ID, by session and request ID: a refusal reaches the agent through one,
/// and through a notice once none waits (thread.rs).
pub(super) static WAITING: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Mutex::default);
/// The website's last failure of each start a task drives, by session and request ID, newest last, until it settles
/// (#1957). Only in memory: a restart forgets it until the next try.
static LAST_TRY: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());
/// Outages can leave many starts waiting: the oldest reasons go first.
const LAST_TRIES: usize = 200;
const APP_NOTE: &str = "Passed to the user's Cloudroom app, which applies it while it is open.";
/// Core can't tell whether the app counts this thread as the caller's child: the user may have moved it there.
const MAYBE_NOTE: &str = "Not linked to this thread, so it went to the user's Cloudroom app. The app applies it only to a thread this one started (such as one the user moved here), while it is open; otherwise nothing happens.";
/// The website's answer when the parent's Core refused the message (web/lib/mobile.ts).
const PARENT_BUSY: &str = "The other thread's Cloudroom is busy or updating. Try again shortly.";
/// The website's answer when the other thread's disk is full or unmeasured (web/lib/mobile.ts, #309): a refusal.
const DISK_FULL: &str = "Not delivered: the other thread's cloud disk is full or can't be measured, so its work is paused. The user can free space there with Clear caches & builds.";
fn unconfirmed(why: &str) -> String {
    format!(
        "Could not confirm your parent got it ({why}). It may have, so sending it again without its request ID may deliver it twice."
    )
}
/// The website's answer to a tell for this thread's parent when it runs on the user's computer: moved there, or never
/// in Cloud (web/lib/mobile.ts, `subagent`).
const PARENT_ON_COMPUTER: &str = "Not delivered: your parent runs on the user's computer, which this message can't reach. It still gets your reply when this turn ends.";
const FOR_APP_NOTE: &str = "Queued: your parent runs on the user's computer, so the user's Cloudroom app delivers this while it is open, or when it next opens. Don't send it again. An app that hasn't updated yet never delivers it; your parent still gets your reply when this turn ends.";
const STARTING: &str = "This child is still starting in its own sandbox.";
/// A relayed `tell --mode queue` ends its request ID with this: the website passes on only the ID and text, and an
/// older Core ignores it and steers, as before (#1517).
pub(super) const QUEUE: &str = "_queue";
/// `thread archive` when the website only queued it (web/lib/mobile.ts `relayKept`), which tries for about two minutes
/// and then tries to tell this thread if it failed. A parent that moved to the Mac meanwhile never hears.
fn archive_queued(id: &str) -> String {
    format!(
        "Archive queued, not confirmed yet: the child's sandbox can't take it right now. Cloudroom keeps trying for a few minutes and tries to tell this thread if it doesn't go through. If you haven't heard back in about 10 minutes and still want it archived, run room-cli thread archive {id} again. Meanwhile thread list hides it, and thread show {id} and thread list --include-archived say archived; they may keep saying so even if it fails."
    )
}

/// The website delivers here, with this Core's token.
pub fn routes() -> Router<Arc<Manager>> {
    Router::new().route("/v1/sessions/{id}/relay", post(receive))
}

/// An app thread ID (`thr_...`) or Compute API sandbox ID (`sbx_...`), which `room-cli thread tell|stop|archive` take for a child in a sandbox of its own.
pub(crate) fn thread_id(id: &str) -> bool {
    id.strip_prefix("thr_")
        .or_else(|| id.strip_prefix("sbx_"))
        .is_some_and(|key| {
            !key.is_empty()
                && key.len() <= 60
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        })
}

/// What the parent last knew of a child in its own sandbox, for `thread list`, and the reports it may still send.
fn note_child(m: &Manager, parent: &str, child: &str, state: &str, late: &Value) {
    let data = json!({"child":child,"state":state,"late":late});
    let _ = m.note(parent, "child_state", data);
}

/// Notes a start's outcome for `child` only while the parent knows it as starting, checked and written under one lock:
/// a late start answer never undoes a reply, stop or archive it heard since (#1058). False when it heard one.
fn note_start(m: &Manager, parent: &str, child: &str, state: &str) -> bool {
    note_unless(m, parent, child, state, None, |s| {
        s.child_states.get(child).is_some_and(|s| s != "starting")
    })
}

/// Notes `state` for `child` unless what the parent knows `kept` it, checked and written under one lock.
fn note_unless(
    m: &Manager,
    parent: &str,
    child: &str,
    state: &str,
    notice: Option<&str>,
    kept: impl FnOnce(&super::Session) -> bool,
) -> bool {
    let mut local = m.local.lock().unwrap();
    if local.sessions.get(parent).is_some_and(kept) {
        return false;
    }
    let _ = local.append(
        parent,
        "child_state",
        json!({"child":child,"state":state,"notice":notice}),
        None,
    );
    true
}

/// How long `thread list` hides a child archived here that the website still lists: it tries a queued archive for 2
/// minutes, then says if it failed.
const ARCHIVING_MS: u64 = 10 * 60_000;

/// Whether a report from `child` leaves it archived. One the archived child had in flight never shows it again
/// (#1000). A queued archive can't name those, so while it may still land, no report shows it again. Any other
/// report updates it, say from a session that replaced it after a restore.
fn holds_archive(s: &super::Session, child: &str, request: &str, now: u64) -> bool {
    s.child_states.get(child).is_some_and(|s| s == "archived")
        && match s.late_reports.get(child) {
            Some(late) => late.contains(request),
            None => (s.child_archived_at.get(child))
                .is_some_and(|at| *at > now.saturating_sub(ARCHIVING_MS)),
        }
}

/// Why a start's try failed, as a fixed sentence: the website's own text may name hosts or carry tokens.
fn try_failure(error: &ApiError) -> String {
    let ApiError::Status(status, _) = error else {
        return "the website could not be reached".to_owned();
    };
    let why = match status {
        500 => "the website hit an error",
        502 => "a step of its setup failed",
        503 => "the website is busy or unavailable",
        504 => "the website took too long",
        _ => "the website failed",
    };
    format!("HTTP {status}, {why}")
}

/// Keeps `why` as the last failure of a start still pending; a try that ends after the start settled is ignored. The
/// check and the write share the session lock a settle is recorded under.
fn note_try(m: &Manager, session: &str, request: &str, why: String) {
    let local = m.local.lock().unwrap();
    if !pending_in(&local, session, request) {
        return;
    }
    let key = format!("{session}/{request}");
    let mut last = LAST_TRY.lock().unwrap();
    last.retain(|(k, _)| *k != key);
    last.push((key, why));
    if last.len() > LAST_TRIES {
        last.remove(0);
    }
}

/// Why the last try of the start `{session}/{request}` failed, while it is pending (`note_try`).
pub(super) fn last_try(key: &str) -> Option<String> {
    let last = LAST_TRY.lock().unwrap();
    let (_, why) = last.iter().rfind(|(k, _)| k == key)?;
    Some(why.clone())
}

/// How long this Core has repeated the start of `child` the website hasn't finished, and why it waits (#1957).
pub(super) fn waiting_start(m: &Manager, parent: &str, child: &str) -> Option<String> {
    let (key, at) = {
        let local = m.local.lock().unwrap();
        let starts = local.sessions.get(parent)?.child_starts.iter();
        let mut waiting = starts.filter(|(_, s)| !s.done && s.error.is_none());
        let (request, start) = waiting.find(|(_, s)| s.child.as_deref() == Some(child))?;
        (format!("{parent}/{request}"), start.at_ms)
    };
    let minutes = crate::observability::now_ms().saturating_sub(at) / 60_000;
    let long = if at > 0 {
        format!(" for {minutes} min")
    } else {
        String::new()
    };
    let last = last_try(&key).unwrap_or_else(|| "its sandbox is being set up".to_owned());
    Some(format!(
        "Cloudroom has been starting it{long} and keeps trying (last: {last})."
    ))
}

/// `tell`, `stop` or `archive` from the calling session to a child in a sandbox of its own. `to_parent`: a
/// `tell --parent`, which the website sends to the parent it saved now, not `id`, this session's first one (#968).
pub(super) async fn command(
    m: &Manager,
    caller: &str,
    id: &str,
    action: &str,
    tell: Option<(&str, &str)>,
    to_parent: bool,
    key: Option<&str>,
) -> Result<Json<Value>, Failure> {
    // A caller sharing another thread's sandbox has no link of its own on the website: its children in sandboxes of
    // their own are linked to this sandbox's thread (ADR 20261104-015709), so commands for them go through the
    // website as that thread. Its `tell` to another thread does too, which reaches the same tree; `label` has the
    // website name that thread as the sender, since this caller's session ID means nothing in another sandbox
    // (#177). The app passes on its other commands, and what the website doesn't link, as before: it knows a child
    // the user moved under this caller, or one an older Core had the app start.
    let (shared, mine, up, own) = {
        let local = m.local.lock().unwrap();
        let session = local.sessions.get(caller);
        let mine = session.is_some_and(|s| s.child_states.contains_key(id));
        let up = to_parent || session.and_then(|s| s.parent_thread()) == Some(id);
        // The sandbox's own thread: not a child started in it (still one once detached) or a side chat, for which
        // the website answers as that thread.
        let own =
            session.is_some_and(|s| !s.shared_child() && super::children::fork_of(s).is_none());
        (
            session.is_some_and(|s| s.parent_session.is_some()),
            mine,
            up,
            own,
        )
    };
    let other = shared && !mine;
    let Some(api) = m
        .history
        .api
        .as_ref()
        .filter(|_| !other || action == "tell")
    else {
        return via_app(
            m,
            caller,
            id,
            action,
            tell,
            if other { MAYBE_NOTE } else { APP_NOTE },
        );
    };
    // A tell's own ID (`tell --request-id`), with `QUEUE` at its end for `--mode queue`: the same one again is the
    // same request, which its Core takes once.
    let request = match key {
        Some(key) => format!("relay_{key}"),
        None => format!(
            "relay_{}",
            random_key().map_err(|e| fail(StatusCode::SERVICE_UNAVAILABLE, &e.to_string()))?
        ),
    };
    let text = tell.map(|(text, _)| text);
    let body = json!({"action":action,"thread":id,"text":text,"request_id":request,"label":other,"parent":to_parent});
    let failed = start_error(m, caller, id).filter(|_| action != "archive");
    let unlock_session = (!(shared && !up)).then_some(caller);
    let unlock_action = match action {
        "stop" => "stop another thread",
        "archive" => "archive another thread",
        _ => "message another thread",
    };
    let mut answer = match super::history::with_unlock(
        m,
        unlock_session,
        unlock_action,
        Some(id),
        || api.post_waking("relay", &body),
    )
    .await
    {
        // The website may not know a child that just started yet (#317).
        Err(ApiError::Status(404, _)) if starting(m, caller, true).iter().any(|c| c == id) => {
            let why = waiting_start(m, caller, id).map(|why| format!("{why} Retry later."));
            let why = why.unwrap_or_else(|| "Retry in a few seconds.".to_owned());
            return Err(fail(
                StatusCode::SERVICE_UNAVAILABLE,
                &format!("{STARTING} {why}"),
            ));
        }
        // Its start was refused, so no agent runs there to message or stop. A stop of one that never woke gets the
        // website's 409 "it may still start" instead, which a final refusal makes untrue (#1058).
        Err(ApiError::Status(status, _))
            if failed.is_some() && (status == 404 || (status == 409 && action == "stop")) =>
        {
            let why = failed.unwrap_or_default();
            return Err(fail(
                StatusCode::CONFLICT,
                &format!(
                    "This child could not be started ({why}), so nothing runs there. To clean it up: room-cli thread archive {id}"
                ),
            ));
        }
        Err(ApiError::Status(403 | 404, _)) if shared && !up => {
            return via_app(
                m,
                caller,
                id,
                action,
                tell,
                if other { MAYBE_NOTE } else { APP_NOTE },
            );
        }
        // Core had no parent, and the website has none it can reach: as before (#994).
        Err(ApiError::Status(404, _)) if id == "parent" => {
            return Err(fail(StatusCode::CONFLICT, NO_PARENT));
        }
        Err(ApiError::Status(503, ref message)) if up && message == DISK_FULL => {
            return Err(fail(
                StatusCode::CONFLICT,
                "Not delivered: your parent's cloud disk is full or can't be measured, so its work is paused. The user can free space in your parent's thread with Clear caches & builds; send it again after that.",
            ));
        }
        // The parent may have it already: only a resend under this request ID is safe (thread.rs `resend`). Only
        // the website's own "parent busy" 503 means the parent refused it.
        Err(ApiError::Status(status, ref message))
            if up && status >= 500 && !(status == 503 && message == PARENT_BUSY) =>
        {
            return Err(fail(
                StatusCode::BAD_GATEWAY,
                &unconfirmed(&format!("HTTP {status}")),
            ));
        }
        Err(ApiError::Network(_)) if up => {
            return Err(fail(StatusCode::BAD_GATEWAY, &unconfirmed("network error")));
        }
        // Its parent runs on the user's computer (#247, #1015), which nothing in Cloud reaches: the message waits in
        // this thread's own records, which the app follows, and the app sends it to the parent it knows. Only for the
        // sandbox's own thread: the website answered for it, and another session's parent isn't its parent.
        Err(ApiError::Status(410, message))
            if action == "tell" && own && message == PARENT_ON_COMPUTER =>
        {
            let data = json!({"text":text,"queue":request.ends_with(QUEUE)});
            let _ = record(m, caller, "parent_tell", data)?;
            return Ok(Json(json!({"id":id,"state":"queued","note":FOR_APP_NOTE})));
        }
        answer => answer
            .map_err(|error| website_failure(beside(m, caller, id, error), "reach the child"))?,
    };
    let state = match action {
        "tell" => "running",
        "stop" => "stopped",
        _ => "archived",
    };
    // Only its own subagent reports back, so only that counts as a child at work: never its parent, nor another
    // thread the website says isn't under it (`own`).
    let own = answer.as_object_mut().and_then(|a| a.remove("own")) != Some(json!(false));
    if !other && !up && own {
        // An archive its child's Core took names the reports it may still send (#1000); a queued one names none.
        let late = answer["late"].take();
        note_child(m, caller, id, state, &late);
    }
    // Noted as archived above, as before, though the website only queued it (#1947): the agent hears so.
    if action == "archive" && answer["state"] == "queued" {
        answer["note"] = json!(archive_queued(id));
    }
    answer["id"] = json!(id);
    if let Some(key) = key {
        answer["request_id"] = json!(key.strip_suffix(QUEUE).unwrap_or(key));
    }
    Ok(Json(answer))
}

/// `thread compact` on a child in a sandbox of its own, through the website only: older apps refuse it as a
/// `child_command`.
pub(super) async fn compact(
    m: &Manager,
    caller: &str,
    id: &str,
    then: Option<&str>,
) -> Result<Json<Value>, Failure> {
    // A session sharing this sandbox reaches through the website as its thread: only its own children.
    let foreign = (m.local.lock().unwrap().sessions.get(caller))
        .is_some_and(|s| s.parent_session.is_some() && !s.child_states.contains_key(id));
    if foreign {
        return Err(fail(
            StatusCode::FORBIDDEN,
            "Only the thread that started this child can compact it.",
        ));
    }
    let Some(api) = m.history.api.as_ref() else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Cloudroom's website is unavailable, so this child can't be compacted.",
        ));
    };
    let key = random_key().map_err(|e| fail(StatusCode::SERVICE_UNAVAILABLE, &e.to_string()))?;
    let body =
        json!({"action":"compact","thread":id,"text":then,"request_id":format!("relay_{key}")});
    let mut answer = (api.post_waking("relay", &body).await)
        .map_err(|error| website_failure(error, "reach the child"))?;
    // `thread wait --children` waits for its follow-up turn, which reports back like any other.
    if then.is_some() {
        note_child(m, caller, id, "running", &Value::Null);
    }
    answer["id"] = json!(id);
    Ok(Json(answer))
}

/// `thread pin` on a child in a sandbox of its own, through the website only: older apps refuse it as a
/// `child_command`, and the website pins it without waking its sandbox.
pub(super) async fn pin(m: &Manager, caller: &str, id: &str) -> Result<Json<Value>, Failure> {
    let foreign = (m.local.lock().unwrap().sessions.get(caller))
        .is_some_and(|s| s.parent_session.is_some() && !s.child_states.contains_key(id));
    if foreign {
        return Err(fail(
            StatusCode::FORBIDDEN,
            "Only the thread that started this child can pin it.",
        ));
    }
    let Some(api) = m.history.api.as_ref() else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Cloudroom's website is unavailable, so this child can't be pinned.",
        ));
    };
    let key = random_key().map_err(|e| fail(StatusCode::SERVICE_UNAVAILABLE, &e.to_string()))?;
    let body = json!({"action":"pin","thread":id,"request_id":format!("relay_{key}")});
    let mut answer = (api.post("relay", &body).await)
        .map_err(|error| website_failure(error, "reach the child"))?;
    answer["id"] = json!(id);
    Ok(Json(answer))
}

/// The app applies it to a child the caller started, whenever it next reads the caller's thread.
fn via_app(
    m: &Manager,
    caller: &str,
    id: &str,
    action: &str,
    tell: Option<(&str, &str)>,
    note: &str,
) -> Result<Json<Value>, Failure> {
    let mut data = json!({"id":id,"action":action});
    if let Some((text, mode)) = tell {
        data["text"] = json!(text);
        data["mode"] = json!(mode);
    }
    let _ = record(m, caller, "child_command", data)?;
    Ok(Json(json!({"id":id,"state":"requested","note":note})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Relayed {
    request_id: String,
    action: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    target_request_id: Option<String>,
    /// A report: the child's thread ID and title, from the website's records, and how its turn ended.
    #[serde(default)]
    child: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    reply: Option<String>,
}

/// Whether a prompt ID is protected as an initial or teleport handoff prompt.
fn is_protected_prompt(session: &Session, id: &str) -> bool {
    session.first_prompt.as_deref() == Some(id)
        || session.receipts.get(id).is_some_and(|r| {
            r.input["teleport_handoff"] == true || r.input["retry_of_first"] == true
        })
}

/// Whether a queued request ID is a cancellable follow-up prompt (not active, initial, handoff, or cancelled).
fn is_queued_follow_up(session: &Session, id: &str) -> bool {
    session.current_request.as_deref() != Some(id)
        && !is_protected_prompt(session, id)
        && !session.prompts.get(id).is_some_and(|p| p.cancelled)
        && session
            .receipts
            .get(id)
            .is_some_and(|r| r.command == "prompt")
}

/// Cancels one pending queued follow-up prompt on a local Core session, preserving initial/handoff prompts.
pub(super) fn delete_session_queued(
    m: &Arc<Manager>,
    session_id: &str,
    request_id: String,
    target: &str,
) -> Result<(), Failure> {
    {
        let local = m.local.lock().unwrap();
        let Some(session) = local.sessions.get(session_id) else {
            return Err(fail(StatusCode::NOT_FOUND, "Unknown session"));
        };
        if is_protected_prompt(session, target) {
            return Err(fail(
                StatusCode::CONFLICT,
                "Initial or handoff prompt cannot be deleted from the queue.",
            ));
        }
    }
    let _ = m
        .command(
            session_id,
            request_id,
            "cancel",
            json!({"target_request_id": target}),
        )
        .map_err(session_failure)?;
    Ok(())
}

/// Pending queued prompts of a local Core session, with Cloudroom's own instructions stripped.
pub(super) fn session_queue_json(session: &Session) -> Value {
    let mut seen = HashSet::new();
    let mut items = Vec::new();
    let mut clipped = false;
    for id in &session.queue {
        if !seen.insert(id.as_str()) || !is_queued_follow_up(session, id) {
            continue;
        }
        let raw = super::prompt::latest(&session.prompts, &session.receipts, id)
            .map(super::prompt::text)
            .unwrap_or_default();
        let visible = super::prompt::visible_text(&raw);
        let mut text: String = visible.chars().take(4_000).collect();
        let cut = text.len() < visible.len();
        if cut {
            text.pop();
            text.push('…');
        }
        let sent = session
            .receipts
            .get(id)
            .and_then(|r| r.input["sent"].as_u64());
        let mut entry = json!({
            "id": id,
            "text": text,
            "pausedByStop": session.queue_paused,
        });
        if session.hard_queued(id) {
            entry["hardQueue"] = json!(true);
        }
        // Clipped to bound the answer (the website reads at most 1 MB of it): say so (#6106).
        if cut {
            entry["truncated"] = json!(true);
            clipped = true;
        }
        if let Some(sent) = sent {
            entry["createdAt"] = json!(sent);
        }
        items.push(entry);
    }
    json!({
        "state": session.state,
        "paused": session.queue_paused,
        "queuedMessages": items,
        "truncated": clipped,
    })
}

/// Cancels every pending queued prompt on a local Core session, skipping any that started concurrently.
pub(super) fn clear_session_queue(
    m: &Arc<Manager>,
    session_id: &str,
    request_prefix: &str,
) -> Result<Value, Failure> {
    let pending: Vec<String> = {
        let local = m.local.lock().unwrap();
        let Some(session) = local.sessions.get(session_id) else {
            return Err(fail(StatusCode::NOT_FOUND, "Unknown session"));
        };
        let mut seen = HashSet::new();
        session
            .queue
            .iter()
            .filter(|id| seen.insert(id.as_str()) && is_queued_follow_up(session, id))
            .cloned()
            .collect()
    };
    let mut deleted = Vec::new();
    for (index, target) in pending.into_iter().rev().enumerate() {
        let req_id = format!("{request_prefix}_{index}");
        match m.command(
            session_id,
            req_id,
            "cancel",
            json!({"target_request_id": target}),
        ) {
            Ok(_) => deleted.push(target),
            Err(super::Error::Conflict(
                "queued message is no longer pending" | "queued message is already being sent",
            )) => continue,
            Err(error) => return Err(session_failure(error)),
        }
    }
    deleted.reverse();
    Ok(json!({ "deleted": deleted, "count": deleted.len() }))
}

/// A message for this session from a related thread in another sandbox. A retried request does nothing new.
async fn receive(
    State(m): State<Arc<Manager>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(input): Json<Relayed>,
) -> Result<Json<Value>, Failure> {
    let bad = |message: &str| fail(StatusCode::BAD_REQUEST, message);
    let request = input.request_id;
    if request.is_empty()
        || request.len() > 58
        || !request
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
    {
        return Err(bad("invalid request_id"));
    }
    // A child that a session sharing this sandbox started is linked to this sandbox's thread: its reports and
    // messages go to the session that started it.
    let from = match input.action.as_str() {
        "report" => input.child.clone(),
        "tell" => input.text.as_deref().and_then(tell_sender),
        _ => None,
    };
    let owner = from.as_deref().and_then(|child| starter(&m, child));
    // A report from a child no session here has named yet, while a start is still unnamed, may be that start's:
    // it waits, so it can't land on the wrong session. One a session here already knows never waits.
    let unnamed = |local: &Local| {
        let knows = |s: &Session| {
            let known = |c: &String| s.started.contains(c) || s.child_states.contains_key(c);
            from.as_ref().is_some_and(known)
        };
        unnamed_start(local) && !local.sessions.values().any(knows)
    };
    if input.action == "report" && owner.is_none() && unnamed(&m.local.lock().unwrap()) {
        return Err(fail(
            StatusCode::SERVICE_UNAVAILABLE,
            "This child's start isn't recorded yet. Retry shortly.",
        ));
    }
    let id = owner.unwrap_or(id);
    if !m.local.lock().unwrap().sessions.contains_key(&id) {
        return Err(fail(StatusCode::NOT_FOUND, "Unknown session"));
    }
    let report = input.action == "report";
    let mut asked = false;
    // A retry an earlier session of this thread already took, before a switch or project move (answered below).
    let earlier = taken_before(&m.local.lock().unwrap(), &id, &request, report);
    let text = match input.action.as_str() {
        "tell" => input
            .text
            .filter(|t| !t.trim().is_empty() && t.len() <= super::MAX_PROMPT)
            .ok_or_else(|| bad("invalid text"))?,
        "report" => {
            let child = input.child.filter(|c| thread_id(c));
            let child = child.ok_or_else(|| bad("invalid child"))?;
            let state = input.state.as_deref().unwrap_or("unknown");
            let known = match state {
                "completed" => "replied",
                "interrupted" => "stopped",
                _ => "error",
            };
            let now = crate::observability::now_ms();
            // A retry this thread already took leaves what the parent heard of the child since, say the newer turn its
            // tell started, so `thread wait --children` still waits for that one (#1579).
            let took = |s: &Session| {
                s.receipts.contains_key(&request)
                    || s.receipts.contains_key(&format!("{request}_steer"))
            };
            // It was told something since its last report (not a tell of its own), so this one likely answers its parent.
            asked = (m.local.lock().unwrap().sessions.get(&id)).is_some_and(|s| {
                (s.child_states.get(&child)).is_some_and(|state| state == "running")
                    && (s.receipts.values()).any(|r| {
                        r.input["relay_from"] == child.as_str() && r.input["wait_until"].is_u64()
                    })
            });
            if earlier.is_none() {
                note_unless(&m, &id, &child, known, Some(&request), |s| {
                    holds_archive(s, &child, &request, now) || took(s)
                });
            }
            let background = headers
                .get("x-cloudroom-background")
                .is_some_and(|v| v == "1");
            notice(
                &child,
                input.title,
                state,
                input.error,
                input.reply,
                background,
            )
        }
        // Then its agent exits with everything it started, like `thread stop` in one sandbox (#607), Codex aside.
        "stop" => {
            let receipt = m
                .command(&id, request.clone(), "stop", json!({}))
                .map_err(session_failure)?;
            if m.stop_sleeps(&id) {
                let sleep = json!({"end_jobs":true});
                let _ = m.command(&id, format!("{request}_sleep"), "sleep", sleep);
            }
            return Ok(Json(json!({"id":id,"state":receipt.state})));
        }
        // From its parent's `thread compact`: now, or once the running turn ends, then its follow-up.
        "compact" => {
            let then = input.text.as_deref();
            if then.is_some_and(|t| t.len() > super::MAX_PROMPT) {
                return Err(bad("invalid text"));
            }
            let receipt = (m.compact_then(&id, request, then)).map_err(session_failure)?;
            let note = compact_note(&receipt);
            return Ok(Json(json!({"id":id,"state":receipt.state,"note":note})));
        }
        "queue_list" => {
            let local = m.local.lock().unwrap();
            let Some(session) = local.sessions.get(&id) else {
                return Err(fail(StatusCode::NOT_FOUND, "Unknown session"));
            };
            return Ok(Json(session_queue_json(session)));
        }
        "queue_delete" => {
            let target = input
                .target_request_id
                .filter(|t| !t.is_empty() && t.len() <= 120)
                .ok_or_else(|| bad("invalid target_request_id"))?;
            delete_session_queued(&m, &id, request, &target)?;
            return Ok(Json(json!({"id": id, "deleted": target})));
        }
        "queue_clear" => {
            let mut cleared = clear_session_queue(&m, &id, &request)?;
            cleared["id"] = json!(id);
            return Ok(Json(cleared));
        }
        // Like `thread archive --self`: the app archives it whenever it next reads the thread.
        "archive" => {
            retire(&m, &id)?;
            archive_under(&m, &id)?;
            // Even when an older archive is recorded: a restore while the sandbox slept never reached this Core, so
            // only a new record, reported with this wake, archives the thread again (#1634).
            let _ = record(
                &m,
                &id,
                "archive",
                json!({"archived":true,"wake":m.wake_id()}),
            )?;
            // Archived, it sends no new reports, but one may be in flight, and an earlier session of this thread (say,
            // before a harness switch) may still send its own: the parent holds the archive against those.
            let local = m.local.lock().unwrap();
            let sending = local
                .sessions
                .values()
                .filter(|s| s.session_id == id || (!s.archived && s.parent_thread().is_some()));
            let late: Vec<String> = sending
                .flat_map(|s| {
                    unreported(s)
                        .into_iter()
                        .map(|(r, _)| notice_ids(&s.session_id, &r.request_id).1)
                })
                .collect();
            drop(local);
            return Ok(Json(json!({"id":id,"state":"archived","late":late})));
        }
        _ => return Err(bad("unknown action")),
    };
    // The thread that sent a tell, from the website's own records (web/lib/mobile.ts): the app then shows it as that
    // agent's message, as in Local (#1369). A header, since older Cores refuse unknown body fields.
    let sender = headers
        .get("x-cloudroom-sender")
        .and_then(|v| v.to_str().ok());
    // Optional Burn Coach note attached by the website on child reports (header so older Cores never 400 on body).
    let burn_note = (input.action == "report")
        .then(|| headers.get("x-cloudroom-burn-note")?.to_str().ok())
        .flatten()
        .filter(|v| !v.is_empty() && v.len() <= 2048)
        .and_then(|v| String::from_utf8(crate::fs::unbase64(v)).ok())
        .filter(|s| !s.trim().is_empty());
    let text = match burn_note {
        Some(note) => format!("{text}\n\n{note}"),
        None => text,
    };
    let mut prompt = json!({"text":text});
    if report {
        prompt["wait_until"] = json!(wait_until(asked));
    }
    if let Some(sender) = sender.filter(|s| input.action == "tell" && thread_id(s)) {
        prompt["sender_thread_id"] = json!(sender);
    }
    let queue = input.action == "tell" && request.ends_with(QUEUE);
    // Its thread, kept with it: a newer message from that thread never passes it while it waits (#3074). A tell's is
    // the website's header, else its tag. A tell sent with `--mode queue` holds nothing back.
    let named = prompt["sender_thread_id"].as_str().map(str::to_owned);
    if let Some(thread) = named.or(from.clone()).filter(|t| thread_id(t) && !queue) {
        prompt["relay_from"] = json!(thread);
    }
    // A retry an earlier session of this thread already took isn't sent again; one still being steered there is
    // retried, as below.
    match earlier {
        Some((_, true)) => {
            return Err(fail(
                StatusCode::SERVICE_UNAVAILABLE,
                "Not confirmed yet. Retry.",
            ));
        }
        Some((state, false)) => return Ok(Json(json!({"id":id,"state":state,"repeat":true}))),
        None => {}
    }
    // A full or unmeasured disk refuses a tell, also where the user's own message would wait (#606), so its sender
    // hears why (web/lib/mobile.ts, #309) instead of waiting on a paused agent. A retry of one already accepted
    // gets its receipt from `deliver`, so its sender never sends it twice.
    let known = || {
        let steer = m.receipt(&id, &format!("{request}_steer"));
        m.receipt(&id, &request).is_some() || steer.is_some_and(|s| s.state != "failed")
    };
    if input.action == "tell" && m.storage.blocks() && !known() {
        let refused = super::Error::Conflict("storage unsafe; new execution is blocked");
        return Err(session_failure(refused));
    }
    // Its own child's report restarts a lost agent too, as its parent's tell does: it waits for that child.
    // A non-parent tell only revives a failed start (never a ProcessLost session, #1629).
    if report || from.is_none() {
        revive(&m, &id, &request, None, !report);
    } else if input.action == "tell" {
        super::thread::revive_failed_start(&m, &id, &request, None);
    }
    let answer = deliver(&m, &id, &request, prompt.clone(), true, None, queue).await?;
    let steering = m.receipt(&id, &format!("{request}_steer"));
    // A report follows the rule for a child in this sandbox (children.rs `steered`): a steer that did not reach the
    // agent and no longer can falls back to the queue, so the parent always hears of the turn.
    let lost = |s: &super::Receipt| {
        let local = m.local.lock().unwrap();
        local.sessions.get(&id).is_some_and(|p| !steered(p, s))
    };
    if report && m.receipt(&id, &request).is_none() && steering.as_ref().is_some_and(lost) {
        return deliver(&m, &id, &request, prompt, true, None, true).await;
    }
    // A steer not yet confirmed may still fail; the sender retries, and a failed steer is then queued instead.
    if m.receipt(&id, &request).is_none() && steering.is_some_and(|s| s.state == "accepted") {
        return Err(fail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Not confirmed yet. Retry.",
        ));
    }
    Ok(answer)
}

/// The thread a relayed message names as its sender. `[bb message ...]` is what every sender writes today; the plain
/// tag is read too, so senders can drop the "bb" once every Core reads both.
fn tell_sender(text: &str) -> Option<String> {
    let rest = text
        .strip_prefix("[bb message from thread:")
        .or_else(|| text.strip_prefix("[message from thread:"))?;
    Some(rest[..rest.find(']')?].to_owned())
}

/// The session sharing this sandbox that started `child` through the website. The thread's own sessions take what
/// the website addresses to it: after a model switch, that is the current one, not the one that started it.
fn starter(m: &Manager, child: &str) -> Option<String> {
    let local = m.local.lock().unwrap();
    local
        .sessions
        .values()
        .find(|s| s.parent_session.is_some() && s.started.contains(child))
        .map(|s| s.session_id.clone())
}

/// A child start here the website hasn't named yet.
fn unnamed_start(local: &Local) -> bool {
    local.sessions.values().any(|s| {
        !s.archived
            && s.child_starts
                .values()
                .any(|c| c.child.is_none() && !c.done && c.error.is_none())
    })
}

/// A session's finished turns not yet reported to its parent in another sandbox, each with when it is due.
fn unreported(s: &Session) -> Vec<(&super::Receipt, u64)> {
    untold(s, |r| s.reported.contains(&r.request_id))
}

/// The turns a session whose parent runs in another sandbox still owes it, each with when it is due. An archived one
/// owes only the turn it archived itself in, so its parent hears how its task ended.
fn owed(s: &Session) -> impl Iterator<Item = (&super::Receipt, u64)> {
    (unreported(s).into_iter())
        .filter(move |(r, _)| !s.archived || s.archive_turn.as_ref() == Some(&r.request_id))
}

/// The first owed turn due by `now`, its report, and its `report_key` (`None`: a repeat, marked reported unsent).
fn next_report(local: &Local, now: u64) -> Option<(String, String, Value, Option<Value>)> {
    local
        .sessions
        .values()
        .filter(|s| s.parent_thread().is_some())
        .find_map(|s| {
            let (r, _) = owed(s).find(|(_, at)| *at <= now)?;
            let reply = s
                .replies
                .iter()
                .find(|(id, _)| *id == r.request_id)
                .map(|(_, text)| text.chars().take(NOTICE_REPLY_CHARS + 1).collect::<String>());
            let (_, queued) = notice_ids(&s.session_id, &r.request_id);
            let error = r.error.as_ref().map(|e| e.chars().take(2000).collect::<String>());
            let mut body = json!({"action":"report","request_id":queued,"state":r.state,"error":error,"reply":reply});
            // The website passes it on as a header, since older Cores refuse unknown body fields (`receive`).
            if r.input["background"] == true {
                body["background"] = json!(true);
            }
            let key = super::children::report_key(s, r);
            Some((s.session_id.clone(), r.request_id.clone(), body, key))
        })
}

/// A turn that ended longer ago than this is old news on the phone: its sandbox slept before it could send.
const PUSH_FRESH_MS: u64 = 10 * 60 * 1000;

/// The first non-empty line of `text`, at most `max` characters.
pub(super) fn first_line(text: &str, max: usize) -> String {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .unwrap_or("");
    line.chars().take(max).collect()
}

/// The phone push a top-level thread owes (ADR 20261119-190200): its newest finished turn (a prompt's, or one the agent
/// began itself that replied), once it is idle with
/// nothing queued and not archived, so a loop run that archives itself stays quiet. Older turns count as covered by it.
/// Gives the session, when that turn ended (saved either way), and the report, or none when it shouldn't buzz: Stop
/// ended it, it predates this Core, or it is old news.
fn next_push(local: &Local, now: u64) -> Option<(String, u64, Option<Value>)> {
    local.sessions.values().find_map(|s| {
        // Busy covers a compaction or a start still running with no prompt of its own; a rewind replaces the reply.
        let rewinding = s.rewind_request.is_some()
            || matches!(s.state, SessionState::Rewinding | SessionState::Interrupting);
        if s.busy() || rewinding || !s.queue.is_empty() || s.archived || s.parent_session.is_some() {
            return None;
        }
        let (r, ended) = (s.receipts.values())
            // Prompts, and turns the agent began itself only when they replied, so an empty one covers nothing.
            .filter(|r| r.command == "prompt" || (r.command == "auto" && r.input.get("push").is_some()))
            .filter(|r| super::children::FINISHED.contains(&r.state.as_str()))
            .filter_map(|r| Some((r, r.input["ended"].as_u64()?)))
            .max_by_key(|(_, ended)| *ended)?;
        if ended <= s.pushed_until || s.parent_thread().is_some() {
            return None;
        }
        let fresh = r.input["push"].is_string() && now.saturating_sub(ended) < PUSH_FRESH_MS;
        // The website takes `completed` or `failed`: a turn lost with an error (its agent died, `unknown_after_restart`)
        // is a failure to the user.
        let state = if r.state == "completed" { "completed" } else { "failed" };
        let body = fresh.then(|| {
            json!({"request_id":r.request_id,"session":s.session_id,"state":state,"line":r.input["push"]})
        });
        Some((s.session_id.clone(), ended, body))
    })
}

/// When the next owed turn falls due: a held one once its child is quiet, `u64::MAX` while it runs a turn.
fn next_due(local: &Local) -> Option<u64> {
    let parented = local
        .sessions
        .values()
        .filter(|s| s.parent_thread().is_some());
    parented.flat_map(|s| owed(s).map(|(_, at)| at)).min()
}

/// `thread list` also shows children in sandboxes of their own, at any depth, from the website's links (ADR 0256):
/// what this thread last heard of each, or else its sandbox's state. Ones started in the last few minutes show as
/// `starting` until their sandbox wakes, linked or not. `wait` caps the website's answer: `status` must not hang on it.
/// Returns what the website saves now for this sandbox's thread, when the caller is that thread: its `parent` (null:
/// top-level), as the user may have moved it since its start (#2785), and its `title` and `pinned` (#3452). A side
/// chat has another thread ID.
pub(super) async fn own_children(
    m: &Manager,
    caller: &str,
    archived: bool,
    answer: &mut Value,
    wait: Duration,
) -> Option<Value> {
    // The website links every child started here to this sandbox's thread: each session lists the ones it started,
    // and the sandbox's thread also those an older app started.
    let (shared, known, mine, others, archiving, thread) = {
        let local = m.local.lock().unwrap();
        let session = local.sessions.get(caller);
        let since = crate::observability::now_ms().saturating_sub(ARCHIVING_MS);
        let archiving: HashSet<String> = (session.into_iter())
            .flat_map(|s| s.child_archived_at.iter().filter(|(_, at)| **at > since))
            .map(|(child, _)| child.clone())
            .collect();
        // Only sessions sharing the sandbox keep theirs apart: the thread lists what its earlier sessions started.
        let others: HashSet<String> = local
            .sessions
            .values()
            .filter(|s| s.session_id != caller && s.parent_session.is_some())
            .flat_map(|s| s.started.iter().cloned())
            .collect();
        (
            session.is_some_and(|s| s.parent_session.is_some()),
            session.map(|s| s.child_states.clone()).unwrap_or_default(),
            session.map(|s| s.started.clone()).unwrap_or_default(),
            others,
            archiving,
            session.and_then(|s| s.thread_id()).map(str::to_owned),
        )
    };
    let api = (m.history.api.as_ref()).filter(|_| !shared || !mine.is_empty())?;
    let flag = if archived { "1" } else { "0" };
    // Without the website's list, the children started in the last few minutes still show.
    let asked = tokio::time::timeout(wait, api.get("children", &[("archived", flag)])).await;
    let late = || ApiError::Network(format!("no answer within {} s", wait.as_secs()));
    let found = match asked.unwrap_or_else(|_| Err(late())) {
        Ok(found) => found,
        Err(error) => {
            answer["note"] = json!(format!(
                "Children in sandboxes of their own are missing: {error}. Retry."
            ));
            Value::Null
        }
    };
    // A side chat has its own thread ID: the website's names the thread whose sandbox it runs in (#3968).
    let main = found["thread"].as_str().filter(|t| {
        (m.local.lock().unwrap().sessions.get(caller))
            .is_some_and(|s| super::children::runs_beside(s, t))
    });
    let own = main.map(|main| json!({"sandboxThread":main})).or_else(|| {
        (thread.is_some() && found["thread"].as_str() == thread.as_deref()).then(|| {
            let keep = |(k, _): &(&String, &Value)| {
                ["parent", "title", "pinned", "archived"].contains(&k.as_str())
            };
            Value::Object(
                found
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(keep)
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect(),
            )
        })
    });
    let Some(list) = answer["children"].as_array_mut() else {
        return own;
    };
    let recent = starting(m, caller, false);
    for child in found["children"].as_array().into_iter().flatten() {
        let id = child["id"].as_str().unwrap_or_default();
        if if shared {
            !mine.contains(id)
        } else {
            others.contains(id)
        } {
            continue;
        }
        let sandbox = child["state"].as_str().unwrap_or("unknown");
        let starting = recent.iter().any(|c| c == id);
        let state = shown(
            sandbox,
            known.get(id).map(String::as_str),
            starting,
            archiving.contains(id),
        );
        // The website may still list a child that was archived a moment ago.
        if state == "archived" && !archived {
            continue;
        }
        let status = super::children::status(state, false);
        let mut item = json!({"id":id,"threadId":id,"title":child["title"],"state":state,"status":status,"parent":child["parent"],"sandbox":"own"});
        agent(child, &mut item);
        // Its sandbox didn't start yet, say after a failed wake, or its start was refused (#1058).
        let refused = start_error(m, caller, id).filter(|_| state == "error");
        let why = waiting_start(m, caller, id).filter(|_| state == "starting");
        let issue = [
            refused.as_deref().or(child["issue"].as_str()),
            why.as_deref(),
        ];
        let issue = issue.into_iter().flatten().collect::<Vec<_>>().join(" ");
        if !issue.is_empty() {
            item["issue"] = json!(issue);
        }
        list.push(item);
    }
    // Children the app just started that the website doesn't link to this thread yet (#317).
    for id in recent {
        let archived = known.get(&id).is_some_and(|s| s == "archived");
        if !archived && !list.iter().any(|c| c["id"] == id.as_str()) {
            let mut item = json!({"id":id,"threadId":id,"title":null,"state":"starting","status":"active","sandbox":"own"});
            // Not linked yet: the website hasn't made its sandbox (#1957).
            if let Some(why) = waiting_start(m, caller, &id) {
                item["issue"] = json!(why);
            }
            list.push(item);
        }
    }
    own
}

/// The agent the website's label names for a child in a sandbox of its own, under Core's harness name, as `thread list`
/// names a shared child's (#3557). The app's Uncensored is Core's Pi. An older website sends neither, and none is added.
fn agent(child: &Value, item: &mut Value) {
    if let Some(name) = child["harness"].as_str() {
        let kind = if name == "uncensored" {
            Some(crate::runtime::Kind::Pi)
        } else {
            crate::runtime::Kind::named(name)
        };
        item["harness"] = kind.map_or_else(|| json!(name), |kind| json!(kind));
    }
    if child["model"].is_string() {
        item["model"] = child["model"].clone();
    }
    if let Some(reasoning) = child.get("reasoning") {
        item["reasoningLevel"] = reasoning.clone();
    }
}

/// A child's state in `thread list`: its sandbox's, or what this thread last heard of it. `archiving`: this thread
/// archived it a moment ago.
fn shown<'a>(sandbox: &'a str, known: Option<&'a str>, starting: bool, archiving: bool) -> &'a str {
    match sandbox {
        "archived" | "deleted" => "archived",
        // The website lists it until the archive lands, and an asleep one's waits for a wake (#1430). Later, asleep
        // means it never landed or the user restored it.
        _ if archiving => "archived",
        "new" if starting => "starting",
        // A sandbox that sleeps or failed runs nothing, whatever its last report here said.
        "asleep" | "failed" => sandbox,
        _ => known.unwrap_or(sandbox),
    }
}

/// Keeps when reports started failing, until one goes through.
fn failed(now: bool) {
    let mut since = FAILING_SINCE.lock().unwrap();
    *since = if now {
        since.or(Some(Instant::now()))
    } else {
        None
    };
}

/// A report still waits for the website, so the sandbox must not sleep yet, unless it has failed for a long time. One
/// held until its child is quiet (#217) never keeps it awake: a drain sends it at once instead (`flush_held`).
pub(super) fn report_pending(local: &Local) -> bool {
    let fresh = |failing: &Mutex<Option<Instant>>| {
        failing
            .lock()
            .unwrap()
            .is_none_or(|since| since.elapsed() < GIVE_UP_AWAKE)
    };
    (next_report(local, crate::observability::now_ms()).is_some() && fresh(&FAILING_SINCE))
        || (next_thread_report(local).is_some() && fresh(&THREAD_FAILING_SINCE))
}

/// The next change a thread owes the website (#237), oldest first. A switch's new session waits until its `continue`
/// landed. An archive waits for the end of its turn and for every other visible thread in the sandbox (a child, a
/// side chat) to be archived too, since the website row is the whole sandbox (docs/scopes/sandboxes.md).
fn next_thread_report(local: &Local) -> Option<(String, Value)> {
    let visible = |s: &Session| {
        !s.archived
            && s.close_request.is_none()
            && !matches!(
                s.state,
                SessionState::Closing
                    | SessionState::Closed
                    | SessionState::Failed
                    | SessionState::ProcessLost
                    | SessionState::SavedHistoryOnly
            )
    };
    local.sessions.values().find_map(|s| {
        let report = s.thread_reports.first()?;
        let waiting = local
            .sessions
            .values()
            .any(|o| o.continuing.as_deref() == Some(&s.session_id));
        let archive = report["kind"] == "archived";
        let others = || {
            local
                .sessions
                .values()
                .any(|o| o.session_id != s.session_id && visible(o))
        };
        let active = s.current_request.is_some()
            || matches!(
                s.state,
                SessionState::Pending
                    | SessionState::WaitingForFiles
                    | SessionState::Starting
                    | SessionState::Resuming
                    | SessionState::StartingTurn
                    | SessionState::Running
                    | SessionState::Interrupting
            );
        // The website can stop this sandbox as soon as it receives the archive.
        let parent_pending = || s.parent_thread().is_some() && owed(s).next().is_some();
        (!waiting
            && s.parent_session.is_none()
            && !(archive && (active || others() || parent_pending())))
        .then(|| (s.session_id.clone(), report.clone()))
    })
}

/// Next live turn state (`working`, `waiting`, `error`, `idle`) to report to the website for the primary session.
/// Only reports real transitions and skips initial `idle` before any prompt has run so new sandboxes stay silent.
/// With its time, taken while `local` is still locked: a turn that starts after this read records a later time, so
/// the website never takes the turn before's end for its own (#3456).
fn next_turn_state(
    local: &Local,
    secrets: &crate::secrets::Secrets,
) -> Option<(String, &'static str, u64)> {
    local.sessions.values().find_map(|s| {
        if s.archived || s.parent_session.is_some() || s.close_request.is_some() {
            return None;
        }
        let waiting_continue = local
            .sessions
            .values()
            .any(|o| o.continuing.as_deref() == Some(&s.session_id));
        if waiting_continue {
            return None;
        }
        let state = s.live_turn_state(secrets.has_pending(&s.session_id));
        // A remote ancestor can only see this sandbox's state. Do not announce idle
        // between a child's turn and its report, or while shared descendants still work.
        if matches!(state, "idle" | "error")
            && s.parent_thread().is_some()
            && (s.has_work()
                || owed(s).next().is_some()
                || super::children::shared_work(local, &s.session_id))
        {
            return None;
        }
        if s.reported_turn_state == Some(state) {
            return None;
        }
        if s.reported_turn_state.is_none() && state == "idle" && !s.has_dispatched {
            return None;
        }
        Some((s.session_id.clone(), state, crate::observability::now_ms()))
    })
}

/// Child starts the website hasn't finished, by session, request ID and the request to repeat. An archived thread's
/// stay unstarted.
fn pending_starts(local: &Local) -> Vec<(String, String, Value)> {
    local
        .sessions
        .values()
        .filter(|s| !s.archived)
        .flat_map(|s| {
            s.child_starts
                .iter()
                .filter(|(_, start)| !start.done && start.error.is_none())
                .map(|(request, start)| (s.session_id.clone(), request.clone(), start.body.clone()))
        })
        .collect()
}

/// Since when child starts have failed, until one call goes through.
static STARTS_FAILING: Mutex<Option<Instant>> = Mutex::new(None);

/// A child start still waits for the website, so the sandbox must not sleep yet, unless calls have failed for a
/// long time. It stays saved either way: the next wake goes on with it.
pub(super) fn start_pending(local: &Local) -> bool {
    let failing = *STARTS_FAILING.lock().unwrap();
    !pending_starts(local).is_empty() && failing.is_none_or(|since| since.elapsed() < GIVE_UP_AWAKE)
}

/// Whether this start still waits: not settled, not cancelled, and its thread not archived.
fn still_pending(m: &Manager, session: &str, request: &str) -> bool {
    pending_in(&m.local.lock().unwrap(), session, request)
}
fn pending_in(local: &Local, session: &str, request: &str) -> bool {
    local.sessions.get(session).is_some_and(|s| {
        !s.archived
            && s.child_starts
                .get(request)
                .is_some_and(|c| !c.done && c.error.is_none())
    })
}

/// Waits up to `limit` for the children `session` still starts to get their first prompt, so its own archive never
/// cancels one its spawn already named (#2562). Returns those still starting then: child IDs, or the request IDs of
/// ones the website hasn't named yet.
pub(super) async fn settle_starts(
    local: &Mutex<Local>,
    session: &str,
    limit: Duration,
) -> Vec<String> {
    let mut changed = local.lock().unwrap().changed.subscribe();
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        let starting: Vec<String> = {
            let local = local.lock().unwrap();
            let starts = local.sessions.get(session).map(|s| s.child_starts.iter());
            (starts.into_iter().flatten())
                .filter(|(request, _)| pending_in(&local, session, request))
                .map(|(request, start)| start.child.clone().unwrap_or_else(|| request.clone()))
                .collect()
        };
        if starting.is_empty()
            || !matches!(
                tokio::time::timeout_at(deadline, changed.changed()).await,
                Ok(Ok(()))
            )
        {
            return starting;
        }
    }
}

/// Repeats a child start until the website says its first prompt is in (each call continues the same start, keyed by
/// this thread and the request ID), refuses it for good, or its thread is archived. Outages are never final: the
/// request stays saved. The parent hears of a refusal the agent wasn't told.
async fn drive_start(
    m: Arc<Manager>,
    api: super::history::Api,
    session: String,
    request: String,
    body: Value,
) {
    let mut wait = Duration::from_secs(3);
    // The child's ID, for the notice of a failure, and how often a same-ID spawn reopened the start.
    let (mut named, reopened) = m
        .local
        .lock()
        .unwrap()
        .sessions
        .get(&session)
        .and_then(|s| s.child_starts.get(&request))
        .map(|s| (s.child.clone(), s.reopened))
        .unwrap_or_default();
    let error = loop {
        if m.is_stopping() || !still_pending(&m, &session, &request) {
            break None;
        }
        let answer = super::history::with_unlock(
            &m,
            Some(&session),
            "start a thread in another project",
            body["project"].as_str(),
            || api.post_waking("child", &body),
        )
        .await;
        {
            let mut failing = STARTS_FAILING.lock().unwrap();
            *failing = match &answer {
                Ok(_) | Err(ApiError::Status(..500, _) | ApiError::ChildFilesNotSaved(_)) => None,
                Err(_) => failing.or(Some(Instant::now())),
            };
        }
        match answer {
            Ok(answer) => {
                // The website answered, so an earlier failure is no longer why it waits (ADR 20261128-121637).
                let key = format!("{session}/{request}");
                LAST_TRY.lock().unwrap().retain(|(k, _)| *k != key);
                let Some(child) = answer["id"].as_str().filter(|c| thread_id(c)) else {
                    break Some(("the website gave no thread ID".to_owned(), false));
                };
                let started = answer["started"] == true;
                note_start(
                    &m,
                    &session,
                    child,
                    if started { "running" } else { "starting" },
                );
                if started {
                    // The app shows it under this thread, Mac on or off (ADR 20261104-015709).
                    let _ = m.note(&session, "own_child", answer.clone());
                }
                let mut state_data = json!({"request_id":request,"child":child,"done":started});
                if let Some(warning) = answer["burn_warning"].as_str().filter(|s| !s.is_empty()) {
                    state_data["burn_warning"] = json!(warning);
                }
                if m.note(&session, "child_start_state", state_data).is_ok() {
                    named = Some(child.to_owned());
                }
                if started {
                    break None;
                }
                // The website keeps starting it meanwhile.
                wait = Duration::from_secs(10);
            }
            // A same-ID spawn can try again after the files change (#3735) or a Cloud cap resets (#2908).
            Err(ApiError::ChildFilesNotSaved(error)) => break Some((error, true)),
            Err(ApiError::Status(status, error)) if status < 500 => {
                break Some((error, status == 429));
            }
            Err(error) => note_try(&m, &session, &request, try_failure(&error)),
        }
        tell_slow_starts(&m, &session).await;
        tokio::time::sleep(wait).await;
        wait = (wait * 2).min(Duration::from_secs(300));
    };
    // A refusal for now this recorded, which a same-ID spawn may reopen (state.rs).
    let mut again = false;
    if let Some((error, retry)) = error {
        let error = error.trim().trim_end_matches('.').to_owned();
        // Recorded under the waiting spawns' lock: a spawn still waiting answers with it, and the parent hears it here
        // only once none does, once per request (thread.rs).
        let (recorded, waiting) = {
            let waiting = WAITING.lock().unwrap();
            let recorded = m
                .note(
                    &session,
                    "child_start_state",
                    json!({"request_id":request,"error":error,"again":retry}),
                )
                .is_ok();
            (recorded, waiting.contains(&format!("{session}/{request}")))
        };
        again = recorded && retry;
        // A named child shows the refusal in `list`, `output` and `tell` even when a waiting spawn answers with it. One
        // the parent has heard of since (say, archived it) keeps that, and gets no late failure notice, as does one a
        // same-ID spawn already asks for again.
        let fresh = named.as_deref().is_none_or(|child| {
            let mut local = m.local.lock().unwrap();
            let kept = (local.sessions.get(&session)).is_some_and(|s| {
                s.child_states.get(child).is_some_and(|s| s != "starting")
                    || (s.child_starts.get(&request)).is_some_and(|c| c.error.is_none())
            });
            if !recorded || kept {
                return false;
            }
            // Marked as this start's refusal, which a reopen undoes (state.rs).
            let data = json!({"child":child,"state":"error","refused":request});
            let _ = local.append(&session, "child_state", data, None);
            true
        });
        // An archived parent never hears: the notice would wake it for a turn (#2562).
        let archived = (m.local.lock().unwrap().sessions.get(&session)).is_some_and(|s| s.archived);
        if recorded && !waiting && fresh && !archived {
            let text = match &named {
                Some(child) => {
                    format!("[Cloudroom] Child thread {child} could not be started: {error}.")
                }
                None => format!(
                    "[Cloudroom] The child thread you spawned with request ID {request} could not be started: {error}."
                ),
            };
            let mut id = format!("start_{}", request.chars().take(40).collect::<String>());
            // Each reopened try's refusal too: one with the same ID would be taken for the first.
            if reopened > 0 {
                id = format!("{id}_{reopened}");
            }
            let prompt = json!({"text":text});
            let _ = deliver(&m, &session, &id, prompt, true, None, false).await;
        }
    }
    stop_driving(&m, &session, &request, again);
}

/// Ends the task driving a start. One refused for now (`again`) that a same-ID spawn reopened meanwhile, which the
/// watcher skipped while this still drove it, goes to the watcher again (#2908).
pub(super) fn stop_driving(m: &Manager, session: &str, request: &str, again: bool) {
    let key = format!("{session}/{request}");
    LAST_TRY.lock().unwrap().retain(|(k, _)| *k != key);
    DRIVING.lock().unwrap().remove(&key);
    if again && still_pending(m, session, request) {
        m.local.lock().unwrap().changed.send_modify(|_| {});
    }
}

/// How long a child may take to start before its parent hears (ADR 20261128-121637).
const SLOW_START_MS: u64 = 10 * 60 * 1000;
/// Starts this close to that join the same notice, so a burst of spawns sends one.
const SLOW_START_SLACK_MS: u64 = 2 * 60 * 1000;

/// The pending starts of `session` its parent hears of now, by request ID, with the child's ID once known: none until
/// one waited 10 minutes, then each one that waited 8, so a burst of spawns shares one notice.
fn slow_starts(local: &Local, session: &str, now: u64) -> Vec<(String, Option<String>)> {
    let Some(s) = local.sessions.get(session).filter(|s| !s.archived) else {
        return Vec::new();
    };
    let waiting = |c: &super::ChildStart, after: u64| {
        !c.done
            && c.error.is_none()
            && !c.slow
            && c.at_ms > 0
            && now.saturating_sub(c.at_ms) >= after
    };
    if !s.child_starts.values().any(|c| waiting(c, SLOW_START_MS)) {
        return Vec::new();
    }
    (s.child_starts.iter())
        .filter(|(_, c)| waiting(c, SLOW_START_MS - SLOW_START_SLACK_MS))
        .map(|(request, c)| (request.clone(), c.child.clone()))
        .collect()
}

/// Ten minutes into a child's start, its parent hears once which of its children haven't started yet, and why. They
/// keep starting: an outage never ends a start (ADR 20261104-015709, 20261128-121637). An archived parent never hears.
async fn tell_slow_starts(m: &Arc<Manager>, session: &str) {
    static TELLING: Mutex<()> = Mutex::new(());
    let late = {
        let _telling = TELLING.lock().unwrap();
        let late = slow_starts(
            &m.local.lock().unwrap(),
            session,
            crate::observability::now_ms(),
        );
        for (request, _) in &late {
            let _ = m.note(
                session,
                "child_start_state",
                json!({"request_id":request,"slow":true}),
            );
        }
        late
    };
    if late.is_empty() {
        return;
    }
    let lines: Vec<String> = (late.iter())
        .map(|(request, child)| {
            let who = match child {
                Some(child) => format!("Child thread {child}"),
                None => format!("The child you spawned with request ID {request}"),
            };
            let why = last_try(&format!("{session}/{request}"))
                .unwrap_or_else(|| "its sandbox is still being set up".to_owned());
            format!("- {who}: {}.", why.trim().trim_end_matches('.'))
        })
        .collect();
    let what = if late.len() == 1 {
        "A child thread you spawned has"
    } else {
        "These child threads you spawned have"
    };
    let text = format!(
        "[Cloudroom] {what} not started after 10 minutes:\n{}\n\nCloudroom keeps trying, and each starts by itself once that clears, so don't spawn duplicates. If the work can't wait, tell the user.",
        lines.join("\n")
    );
    let id = format!("slow_{}", late[0].0.chars().take(40).collect::<String>());
    let _ = deliver(m, session, &id, json!({"text":text}), true, None, false).await;
}

impl super::Session {
    /// The agent's own rename or effort, owed to the website (#237). Only the latest of each, and never a session
    /// sharing another's sandbox: the website row belongs to the sandbox's thread.
    /// Only a record that names its wake is owed: older Cores' records, replayed after an upgrade, and the user's own
    /// changes (which the app sent) never are. The website drops a report from an earlier wake.
    pub(super) fn owe(&mut self, kind: &str, data: &Value, sequence: u64) {
        let value = if kind == "archived" {
            Value::Bool(true)
        } else {
            data[kind].clone()
        };
        self.thread_reports.retain(|report| report["kind"] != kind);
        if self.parent_session.is_some()
            || !data["wake"].is_string()
            || data["user"] == true
            || value.is_null()
        {
            return;
        }
        let mut report = json!({"kind":kind,"value":value,"seq":sequence,"wake":data["wake"]});
        if let Some(at) = data["at"].as_u64() {
            report["at"] = json!(at);
        }
        self.thread_reports.push(report);
    }
}

impl Manager {
    /// Drives each child start the website hasn't finished, saved or new, one task per start.
    pub(super) fn watch_child_starts(self: &Arc<Self>, local: &Local) {
        let Some(api) = self.history.api.clone() else {
            return;
        };
        let manager = self.clone();
        let mut changed = local.changed.subscribe();
        tokio::spawn(async move {
            while !manager.is_stopping() {
                let due = pending_starts(&manager.local.lock().unwrap());
                for (session, request, body) in due {
                    if DRIVING
                        .lock()
                        .unwrap()
                        .insert(format!("{session}/{request}"))
                    {
                        tokio::spawn(drive_start(
                            manager.clone(),
                            api.clone(),
                            session,
                            request,
                            body,
                        ));
                    }
                }
                if changed.changed().await.is_err() {
                    return;
                }
            }
        });
    }

    /// Reports this thread's own changes to the website, which every computer follows (#237): its agent's rename and
    /// effort, and its archive. Kept until the website takes or refuses it; one task for this Core's life.
    pub(super) fn watch_thread_reports(self: &Arc<Self>, local: &Local) {
        let Some(api) = self.history.api.clone() else {
            return;
        };
        let manager = self.clone();
        let mut changed = local.changed.subscribe();
        tokio::spawn(async move {
            let mut wait = Duration::from_secs(5);
            while !manager.is_stopping() {
                let (due, turn_due) = {
                    let local = manager.local.lock().unwrap();
                    let due = next_thread_report(&local);
                    let turn = if due.is_none() {
                        next_turn_state(&local, &manager.secrets)
                    } else {
                        None
                    };
                    (due, turn)
                };
                if let Some((session, turn_state, now)) = turn_due {
                    let body = json!({
                        "request_id": format!("turn_{now}_{turn_state}"),
                        "session": session,
                        "wake": manager.wake_id(),
                        "turn_state": turn_state,
                        "at": now,
                    });
                    let done = match api.post("thread", &body).await {
                        Ok(_) | Err(ApiError::Status(400 | 403 | 404 | 409 | 410, _)) => {
                            if let Some(s) =
                                manager.local.lock().unwrap().sessions.get_mut(&session)
                            {
                                s.reported_turn_state = Some(turn_state);
                            }
                            true
                        }
                        Err(_) => false,
                    };
                    if done {
                        wait = Duration::from_secs(5);
                        continue;
                    }
                    tokio::time::sleep(wait).await;
                    wait = (wait * 2).min(Duration::from_secs(300));
                    continue;
                }
                let Some((session, report)) = due else {
                    if changed.changed().await.is_err() {
                        return;
                    }
                    continue;
                };
                let (seq, kind) = (
                    report["seq"].clone(),
                    report["kind"].as_str().unwrap_or_default().to_owned(),
                );
                // The wake the change was made in: one from an earlier wake (the thread may have been archived
                // and restored meanwhile) is dropped by the website.
                let mut body = json!({"request_id":format!("report_{seq}"),"session":session,"wake":report["wake"]});
                body[kind.as_str()] = report["value"].clone();
                if let Some(at) = report["at"].as_u64() {
                    body["at"] = json!(at);
                }
                // Taken, or refused for good (409: not the thread's session now): never sent again.
                let done = match api.post("thread", &body).await {
                    Ok(_) | Err(ApiError::Status(400 | 403 | 404 | 409 | 410, _)) => manager
                        .note(&session, "thread_report", json!({"seq":seq}))
                        .is_ok(),
                    Err(_) => false,
                };
                // Its own give-up clock, apart from the turn reports' (`failed`).
                {
                    let mut failing = THREAD_FAILING_SINCE.lock().unwrap();
                    *failing = if done {
                        None
                    } else {
                        Some(failing.unwrap_or_else(Instant::now))
                    };
                }
                if done {
                    wait = Duration::from_secs(5);
                    continue;
                }
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(Duration::from_secs(300));
            }
        });
    }

    /// Tells the website each time a top-level thread finishes and goes idle, so it can push to the user's phone
    /// (`next_push`). Retried with backoff, but it never keeps the sandbox awake: a later wake drops it as old news.
    pub(super) fn watch_pushes(self: &Arc<Self>, local: &Local) {
        let Some(api) = self.history.api.clone() else {
            return;
        };
        let manager = self.clone();
        let mut changed = local.changed.subscribe();
        tokio::spawn(async move {
            let mut wait = Duration::from_secs(5);
            while !manager.is_stopping() {
                let due = next_push(
                    &manager.local.lock().unwrap(),
                    crate::observability::now_ms(),
                );
                let Some((session, ended, body)) = due else {
                    if changed.changed().await.is_err() {
                        return;
                    }
                    continue;
                };
                // Taken, or refused for good (no such thread or session now): never sent again.
                let sent = match body {
                    None => true,
                    Some(body) => matches!(
                        api.post("push", &body).await,
                        Ok(_) | Err(ApiError::Status(400 | 403 | 404 | 409 | 410, _))
                    ),
                };
                if sent
                    && manager
                        .note(&session, "push_report", json!({"ended":ended}))
                        .is_ok()
                {
                    wait = Duration::from_secs(5);
                    continue;
                }
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(Duration::from_secs(300));
            }
        });
    }

    /// Reports each finished turn of a child whose parent runs in another sandbox, until the website takes it.
    /// One task for this Core's life: a report that fails waits and retries, so later ones keep their order.
    pub(super) fn watch_reports(self: &Arc<Self>, local: &Local) {
        let Some(api) = self.history.api.clone() else {
            return;
        };
        let manager = self.clone();
        let mut changed = local.changed.subscribe();
        tokio::spawn(async move {
            let mut wait = Duration::from_secs(5);
            while !manager.is_stopping() {
                let (due, held) = {
                    let local = manager.local.lock().unwrap();
                    let now = crate::observability::now_ms();
                    (next_report(&local, now), next_due(&local))
                };
                let Some((session, turn, body, key)) = due else {
                    if !changed_or_due(&mut changed, held).await {
                        return;
                    }
                    continue;
                };
                // A repeat of what the parent last got is marked reported, unsent (#1395).
                let Some(key) = key else {
                    let marked =
                        (manager.note(&session, "parent_report", json!({"request_id":turn})))
                            .is_ok();
                    if !marked {
                        tokio::time::sleep(wait).await;
                    }
                    continue;
                };
                // The parent reads this turn with `thread output`, from saved history: save it first (#1410). The
                // uploader's own upload, 2 s after idle, also takes the harness's last lines, so one covers the turn.
                // While uploads fail, the report goes at once.
                manager.flush_history(Duration::from_secs(5), true).await;
                // Taken, or refused for good (410: the parent is gone or archived): never sent again.
                let report = match api.post_waking("relay", &body).await {
                    Ok(_) => Some(json!({"request_id":turn,"reply":key})),
                    Err(ApiError::Status(400 | 403 | 410, _)) => Some(json!({"request_id":turn})),
                    Err(_) => None,
                };
                let done = report
                    .is_some_and(|data| manager.note(&session, "parent_report", data).is_ok());
                failed(!done);
                if done {
                    wait = Duration::from_secs(5);
                    continue;
                }
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(Duration::from_secs(300));
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::super::thread::SELF_REFUSAL;
    use super::*;

    /// ADR 20261128-121637: ten minutes into a start, its parent hears once of every start that waited 8 minutes or
    /// more, so a burst shares one notice. A started child, and a start already told, are left out.
    #[test]
    fn a_parent_hears_once_of_children_still_not_started() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-slow-starts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        for request in ["old", "burst", "started"] {
            let start = json!({"request_id":request,"body":{"prompt":"go"}});
            local.append("a", "child_start", start, None).unwrap();
        }
        let started = json!({"request_id":"started","child":"thr_done","done":true});
        local
            .append("a", "child_start_state", started, None)
            .unwrap();
        let old = local.sessions["a"].child_starts["old"].at_ms;
        local
            .sessions
            .get_mut("a")
            .unwrap()
            .child_starts
            .get_mut("burst")
            .unwrap()
            .at_ms = old + 90_000;
        assert!(slow_starts(&local, "a", old + SLOW_START_MS - 1).is_empty());
        let mut late = slow_starts(&local, "a", old + SLOW_START_MS);
        late.sort();
        assert_eq!(late, [("burst".to_owned(), None), ("old".to_owned(), None)]);
        for request in ["old", "burst"] {
            let slow = json!({"request_id":request,"slow":true});
            local.append("a", "child_start_state", slow, None).unwrap();
        }
        assert!(slow_starts(&local, "a", old + 3 * SLOW_START_MS).is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// #3557: a child in a sandbox of its own names its agent as a shared child does; an older website's names none.
    #[test]
    fn a_child_of_its_own_names_its_harness_and_model() {
        let cases = [
            (
                json!({"harness":"acp-hermes-agent","model":"x","reasoning":"high"}),
                json!({"harness":"hermes","model":"x","reasoningLevel":"high"}),
            ),
            (json!({"reasoning":null}), json!({"reasoningLevel":null})),
            (json!({"harness":"uncensored"}), json!({"harness":"pi"})),
            (
                json!({"harness":"new-agent"}),
                json!({"harness":"new-agent"}),
            ),
            (json!({"harness":null,"model":null}), json!({})),
        ];
        for (child, named) in cases {
            let mut item = json!({});
            agent(&child, &mut item);
            assert_eq!(item, named);
        }
    }

    /// #3456: a turn state's time comes with it, from under the lock, so a turn started after it was read is never
    /// recorded as older than the turn before's end.
    #[test]
    fn a_turn_state_is_timed_before_the_next_turn_starts() {
        let dir = std::env::temp_dir().join(format!("cloudroom-turn-time-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        local
            .append("a", "state", json!({"state":"idle"}), None)
            .unwrap();
        local.sessions.get_mut("a").unwrap().has_dispatched = true;
        let secrets = crate::secrets::Secrets::default();
        let (session, state, at) = next_turn_state(&local, &secrets).unwrap();
        assert_eq!((session.as_str(), state), ("a", "idle"));
        let start = json!({"state":"starting_turn"});
        let record = local.append("a", "state", start, None).unwrap();
        assert!(record.timestamp_ms.unwrap() >= at);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A thread's own archive waits for the children it still starts (#2562): one whose first prompt goes in meanwhile
    /// is kept, one still starting when the wait ends is named, and the wait ends as soon as the last one starts.
    #[tokio::test]
    async fn an_archive_waits_for_children_still_starting() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-settle-starts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        for (request, child) in [("r1", "thr_one"), ("r2", "thr_two")] {
            let start = json!({"request_id":request,"body":{"prompt":"go"}});
            local.append("a", "child_start", start, None).unwrap();
            let named = json!({"request_id":request,"child":child,"done":false});
            local.append("a", "child_start_state", named, None).unwrap();
        }
        let local = Arc::new(Mutex::new(local));
        let done = |local: &Mutex<Local>, request: &str| {
            let state = json!({"request_id":request,"done":true});
            local
                .lock()
                .unwrap()
                .append("a", "child_start_state", state, None)
                .unwrap();
        };
        let later = |request: &'static str| {
            let local = local.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(50)).await;
                done(&local, request);
            });
        };
        later("r1");
        let starting = settle_starts(&local, "a", Duration::from_millis(500)).await;
        assert_eq!(starting, ["thr_two"]);
        // The wait ends as soon as the last one starts.
        later("r2");
        let quick = tokio::time::timeout(
            Duration::from_secs(1),
            settle_starts(&local, "a", Duration::from_secs(60)),
        );
        assert!(quick.await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A tell for a parent on the user's computer (#247, #1015) waits in the sandbox thread's own records for the app.
    /// A child started in that sandbox and a side chat hear the website's refusal: their parent isn't the thread's.
    #[tokio::test]
    async fn a_tell_for_a_parent_on_the_users_computer_waits_for_the_app() {
        let site = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", site.local_addr().unwrap());
        // The website names every call by the sandbox's thread, so a tell to it is "this thread" (#3968).
        let gone = |Json(body): Json<Value>| async move {
            match body["thread"].as_str() {
                Some("thr_own") => (StatusCode::CONFLICT, Json(json!({"error":SELF_REFUSAL}))),
                _ => (StatusCode::GONE, Json(json!({"error":PARENT_ON_COMPUTER}))),
            }
        };
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = hits.clone();
        let top = move || {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { Json(json!({"thread":"thr_own","parent":null,"archived":true,"children":[]})) }
        };
        let routes = Router::new().route("/relay", post(gone));
        let routes = routes.route("/children", axum::routing::get(top));
        tokio::spawn(async move { axum::serve(site, routes).await });
        let dir =
            std::env::temp_dir().join(format!("cloudroom-parent-tell-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let config = crate::config::Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: dir.clone(),
            repository: dir.clone(),
            api_url: Some(url),
            store: "test".into(),
            instance: None,
            account_home: dir.clone(),
            default_harness: crate::runtime::Kind::Codex,
            harnesses: Default::default(),
            storage: None,
            rpc_timeout: Duration::from_secs(30),
            diagnostic_upload: Duration::from_secs(1),
            previous_exit_wait: Duration::ZERO,
        };
        let m = Manager::open(config).unwrap();
        for (id, input) in [
            (
                "own",
                json!({"thread_id":"thr_own","parent_thread":"thr_boss"}),
            ),
            ("kid", json!({"parent_session":"own"})),
            ("side", json!({"fork":{"session":"own"}})),
            (
                "chat",
                json!({"fork":{"session":"own"},"thread_id":"thr_chat"}),
            ),
            (
                "plain",
                json!({"thread_id":"thr_side","parent_thread":"thr_boss"}),
            ),
        ] {
            let start =
                json!({"request_id":"s","command":"start","state":"completed","input":input});
            m.local
                .lock()
                .unwrap()
                .append(id, "receipt", start, None)
                .unwrap();
        }
        let told = |id: &'static str| {
            let m = m.clone();
            async move {
                let records = m.records(id, 0).await.unwrap().into_iter();
                records
                    .filter(|r| r.kind == "parent_tell")
                    .map(|r| r.data)
                    .collect::<Vec<_>>()
            }
        };
        let tell = Some(("halfway", "queue"));
        let answer = command(&m, "own", "parent", "tell", tell, true, Some("t1_queue"))
            .await
            .unwrap();
        assert_eq!(
            (answer.0["state"].as_str(), answer.0["note"].as_str()),
            (Some("queued"), Some(FOR_APP_NOTE))
        );
        assert_eq!(told("own").await, [json!({"text":"halfway","queue":true})]);
        for id in ["kid", "side"] {
            let refused = command(&m, id, "parent", "tell", tell, true, None)
                .await
                .unwrap_err();
            assert_eq!(
                (refused.0, refused.1.0["error"].as_str()),
                (StatusCode::GONE, Some(PARENT_ON_COMPUTER)),
                "{id}"
            );
            assert!(told(id).await.is_empty(), "{id}");
        }
        // #2785: the sandbox's thread comes with the list, from one website answer, under the parent saved there now
        // (null: top-level). Another thread ID, like a side chat restarted from a plain start, keeps its start's.
        let shown = |id| super::super::thread::listed(&m, id, true, Duration::from_secs(5));
        let own = shown("own").await["thread"].take();
        assert_eq!(
            (&own["id"], &own["parent"]),
            (&json!("thr_own"), &json!(null))
        );
        // #4091: the website archived its row while this Core runs on: `thread show` says so, not "open".
        assert_eq!(own["archived"], true);
        assert!(
            own["note"]
                .as_str()
                .unwrap()
                .contains("CI waits are refused")
        );
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        // #3968: a side chat keeps its own ID and names the thread the website files its calls under, also one a
        // project move restarted without its fork ("plain").
        for (id, thread) in [("chat", "thr_chat"), ("plain", "thr_side")] {
            let chat = shown(id).await["thread"].take();
            assert_eq!(
                (&chat["id"], &chat["sandboxThread"]),
                (&json!(thread), &json!("thr_own"))
            );
            assert_eq!(chat["archived"], false);
            assert!(
                chat["note"]
                    .as_str()
                    .unwrap()
                    .contains("report their turns to it")
            );
        }
        assert_eq!(shown("plain").await["thread"]["parent"], "thr_boss");
        assert!(own.get("sandboxThread").is_none());
        for (id, side) in [
            ("chat", true),
            ("plain", true),
            ("side", true),
            ("own", false),
            ("kid", false),
        ] {
            let message = Some(("hi", "queue"));
            let refused = command(&m, id, "thr_own", "tell", message, false, None).await;
            let said = refused.unwrap_err().1.0["error"]
                .as_str()
                .unwrap()
                .to_owned();
            let want = if side {
                "That is the main thread"
            } else {
                SELF_REFUSAL
            };
            assert!(said.starts_with(want), "{id}: {said}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_relayed_message_names_its_sender_with_or_without_bb() {
        for tag in ["[bb message from thread:", "[message from thread:"] {
            let text = format!("{tag}thr_child]\n\nDone.");
            assert_eq!(tell_sender(&text).as_deref(), Some("thr_child"));
        }
        assert_eq!(tell_sender("Done."), None);
    }

    /// A thread's own rename and archive reach the website once each (#237); a thread sharing its sandbox never
    /// reports, the archive waits for that thread to be archived too, and a user's later prompt cancels it.
    #[test]
    fn a_thread_reports_its_own_changes_once_and_never_for_a_session_sharing_its_sandbox() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-thread-reports-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = |parent: Option<&str>| json!({"request_id":"s","command":"start","state":"completed","input":{"parent_session":parent}});
        local.append("main", "receipt", start(None), None).unwrap();
        local
            .append("kid", "receipt", start(Some("main")), None)
            .unwrap();
        for id in ["main", "kid"] {
            local
                .append(id, "state", json!({"state":"idle"}), None)
                .unwrap();
            local
                .append(
                    id,
                    "title",
                    json!({"title":format!("{id} title"),"wake":"w1"}),
                    None,
                )
                .unwrap();
        }
        // An older Core's record (no wake, replayed after an upgrade) and a user's own rename are never owed.
        local
            .append("main", "title", json!({"title":"old"}), None)
            .unwrap();
        assert!(next_thread_report(&local).is_none());
        local
            .append(
                "main",
                "title",
                json!({"title":"main title","wake":"w1"}),
                None,
            )
            .unwrap();
        let (session, report) = next_thread_report(&local).unwrap();
        assert_eq!(
            (
                session.as_str(),
                report["kind"].as_str(),
                report["value"].as_str(),
                report["wake"].as_str()
            ),
            ("main", Some("title"), Some("main title"), Some("w1"))
        );
        local
            .append("main", "thread_report", json!({"seq":report["seq"]}), None)
            .unwrap();
        assert!(next_thread_report(&local).is_none());
        // Archived while the child still shows, the thread waits; once the child is archived, it reports.
        local
            .append(
                "main",
                "archive",
                json!({"archived":true,"self":true,"wake":"w1"}),
                None,
            )
            .unwrap();
        assert!(next_thread_report(&local).is_none());
        local
            .append("kid", "archive", json!({"archived":true,"user":true}), None)
            .unwrap();
        // Sent with the wake it was made in, also after a restart: a later wake's report would undo an Undo.
        drop(local);
        let mut local = Local::open(&dir).unwrap();
        let (_, archive) = next_thread_report(&local).unwrap();
        // A user's restore (the website tells a running Core on Undo) drops it; archived again, it's owed again.
        local
            .append("main", "unarchive", json!({"user":true}), None)
            .unwrap();
        assert!(next_thread_report(&local).is_none() && !local.sessions["main"].archived);
        // The list dates only the latest archive, none after a restore (#4560). Work the user sent before it, ended or
        // copied after it, never undoes it.
        assert_eq!(local.sessions["main"].archived_since, None);
        let resume = |state: &str| json!({"request_id":"0b6c9a4e-1111-4222-8333-944455556666","command":"resume","state":state,"input":{}});
        local
            .append("main", "receipt", resume("accepted"), None)
            .unwrap();
        let archived_at = local
            .append(
                "main",
                "archive",
                json!({"archived":true,"self":true,"wake":"w1"}),
                None,
            )
            .unwrap()
            .sequence;
        assert_eq!(
            (archive["kind"].as_str(), archive["wake"].as_str()),
            (Some("archived"), Some("w1"))
        );
        // A loop's prompt leaves it owed; the user's own (restored and used again) cancels it, also after a restart.
        let prompt = |id: &str| json!({"request_id":id,"command":"prompt","state":"accepted","input":{"text":"hi"}});
        local
            .append("main", "receipt", prompt("auto_0123_1"), None)
            .unwrap();
        for state in ["completed", "accepted"] {
            local
                .append("main", "receipt", resume(state), None)
                .unwrap();
        }
        assert!(
            local.sessions["main"]
                .thread_reports
                .iter()
                .any(|r| r["kind"] == "archived")
        );
        assert_eq!(local.sessions["main"].archived_since, Some(archived_at));
        local
            .append("main", "receipt", prompt("app_0123456789ab_x"), None)
            .unwrap();
        assert_eq!(local.sessions["main"].archived_since, None);
        drop(local);
        let local = Local::open(&dir).unwrap();
        assert!(local.sessions["main"].thread_reports.is_empty());
        assert_eq!(
            local.sessions["main"].last_app_prompt.as_ref().unwrap()["request_id"],
            "app_0123456789ab_x"
        );
        // The user's prompt came after the archive, also replayed: no app closes the thread for it. Nor for their
        // resume, as an app sends with a message after a Stop.
        assert_eq!(local.sessions["main"].archived_since, None);
        let mut local = local;
        local
            .append(
                "main",
                "archive",
                json!({"archived":true,"user":true}),
                None,
            )
            .unwrap();
        assert!(local.sessions["main"].archived_since.is_some());
        let resumed = json!({"request_id":"1b6c9a4e-1111-4222-8333-944455556666","command":"resume","state":"accepted","input":{}});
        local.append("main", "receipt", resumed, None).unwrap();
        assert_eq!(local.sessions["main"].archived_since, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A child that archives itself still reports the turn it did that in, and only that one, also after a
    /// restart. One archived by its parent reports nothing more.
    #[test]
    fn an_archived_child_reports_only_the_turn_it_archived_itself_in() {
        let dir = std::env::temp_dir().join(format!("cloudroom-relay-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        for id in ["self", "parent"] {
            for receipt in [
                json!({"request_id":"s1","command":"start","state":"completed","input":{"parent_thread":"thr_p"}}),
                json!({"request_id":"p1","command":"prompt","state":"completed","input":{}}),
                json!({"request_id":"p2","command":"prompt","state":"accepted","input":{}}),
            ] {
                local.append(id, "receipt", receipt, None).unwrap();
            }
            let running = json!({"state":"running","request_id":"p2"});
            local.append(id, "state", running, None).unwrap();
            let archive = json!({"archived":true,"self":id == "self"});
            local.append(id, "archive", archive, None).unwrap();
            let p2 = json!({"request_id":"p2","command":"prompt","state":"completed","input":{}});
            local.append(id, "receipt", p2, None).unwrap();
        }
        drop(local);
        let mut local = Local::open(&dir).unwrap();
        let (session, turn, _, _) = next_report(&local, 0).unwrap();
        assert_eq!((session.as_str(), turn.as_str()), ("self", "p2"));
        local
            .append("self", "parent_report", json!({"request_id":"p2"}), None)
            .unwrap();
        assert!(next_report(&local, u64::MAX).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A top-level thread pushes its newest finished turn once, when idle: never a child's, an archived one's, one
    /// Stop ended, one from an older Core, or old news.
    #[test]
    fn a_thread_pushes_its_newest_turn_once_when_idle() {
        let dir = std::env::temp_dir().join(format!("cloudroom-push-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let turn = |local: &mut Local, id: &str, request: &str, state: &str, input: Value| {
            let receipt =
                json!({"request_id":request,"command":"prompt","state":state,"input":input});
            local.append(id, "receipt", receipt, None).unwrap();
            let idle = json!({"state":SessionState::Idle});
            local.append(id, "state", idle, None).unwrap();
        };
        let start = json!({"request_id":"s","command":"start","state":"completed","input":{"parent_thread":"thr_p"}});
        local.append("kid", "receipt", start, None).unwrap();
        turn(
            &mut local,
            "kid",
            "k1",
            "completed",
            json!({"ended":1,"push":"Done"}),
        );
        turn(&mut local, "old", "o1", "completed", json!({"ended":1}));
        let none = |local: &Local, now| next_push(local, now).filter(|(s, ..)| s != "old");
        assert!(none(&local, 2).is_none());
        // An older Core's turn is covered without a push.
        let (session, ended, body) = next_push(&local, 2).unwrap();
        assert_eq!((session.as_str(), ended, body), ("old", 1, None));
        local
            .append("old", "push_report", json!({"ended":1}), None)
            .unwrap();
        assert!(next_push(&local, 2).is_none());
        // Two turns: only the newest, and only once.
        turn(
            &mut local,
            "t",
            "p1",
            "completed",
            json!({"ended":10,"push":"First"}),
        );
        turn(
            &mut local,
            "t",
            "p2",
            "failed",
            json!({"ended":11,"push":"Boom"}),
        );
        let (_, ended, body) = next_push(&local, 12).unwrap();
        assert_eq!(ended, 11);
        assert_eq!(
            body.unwrap(),
            json!({"request_id":"p2","session":"t","state":"failed","line":"Boom"})
        );
        local
            .append("t", "push_report", json!({"ended":11}), None)
            .unwrap();
        assert!(next_push(&local, 12).is_none());
        // A turn lost when its agent died is reported as failed: the website takes only `completed` or `failed`
        // (web/lib/push.ts cloudReport, whose test parses this same report).
        turn(
            &mut local,
            "t",
            "p2b",
            "unknown_after_restart",
            json!({"ended":15,"push":"Agent exited"}),
        );
        assert_eq!(
            next_push(&local, 16).unwrap().2.unwrap(),
            json!({"request_id":"p2b","session":"t","state":"failed","line":"Agent exited"})
        );
        local
            .append("t", "push_report", json!({"ended":15}), None)
            .unwrap();
        // A turn Stop ended, and one that is old news, are covered quietly.
        turn(&mut local, "t", "p3", "interrupted", json!({"ended":20}));
        assert_eq!(next_push(&local, 21).unwrap().2, None);
        local
            .append("t", "push_report", json!({"ended":20}), None)
            .unwrap();
        turn(
            &mut local,
            "t",
            "p4",
            "completed",
            json!({"ended":30,"push":"Late"}),
        );
        assert_eq!(next_push(&local, 30 + PUSH_FRESH_MS).unwrap().2, None);
        local
            .append("t", "push_report", json!({"ended":30}), None)
            .unwrap();
        // Compacting: busy, so nothing yet.
        turn(
            &mut local,
            "t",
            "p5",
            "completed",
            json!({"ended":35,"push":"Compacted"}),
        );
        let running = json!({"state":SessionState::Running});
        local.append("t", "state", running, None).unwrap();
        assert!(next_push(&local, 36).is_none());
        local
            .append("t", "push_report", json!({"ended":35}), None)
            .unwrap();
        // A prompt Core failed itself, before the harness started it, still tells the phone.
        let queued = json!({"request_id":"p6","command":"prompt","state":"accepted","input":{}});
        local.append("t", "receipt", queued, None).unwrap();
        local
            .finish_receipt_with(
                "t",
                "p6",
                "failed",
                Some("Agent login expired\nmore".into()),
            )
            .unwrap();
        local
            .append("t", "state", json!({"state":SessionState::Idle}), None)
            .unwrap();
        let body = next_push(&local, crate::observability::now_ms())
            .unwrap()
            .2
            .unwrap();
        assert_eq!(body["line"], "Agent login expired");
        let ended = local.sessions["t"].receipts["p6"].input["ended"]
            .as_u64()
            .unwrap();
        local
            .append("t", "push_report", json!({"ended":ended}), None)
            .unwrap();
        // A turn lost with an error (its agent died) tells the phone; a self-started one only when it replied.
        let queued = json!({"request_id":"p8","command":"prompt","state":"accepted","input":{}});
        local.append("t", "receipt", queued, None).unwrap();
        local
            .finish_receipt_with(
                "t",
                "p8",
                "unknown_after_restart",
                Some("Agent exited (signal 9)".into()),
            )
            .unwrap();
        let empty = json!({"request_id":"auto_1","command":"auto","state":"completed","input":{"ended":u64::MAX - 3}});
        local.append("t", "receipt", empty, None).unwrap();
        local
            .append("t", "state", json!({"state":SessionState::Idle}), None)
            .unwrap();
        let body = next_push(&local, crate::observability::now_ms())
            .unwrap()
            .2
            .unwrap();
        assert_eq!(body["line"], "Agent exited (signal 9)");
        let said = json!({"request_id":"auto_2","command":"auto","state":"completed","input":{"ended":u64::MAX - 2,"push":"Build passed"}});
        local.append("t", "receipt", said, None).unwrap();
        let body = next_push(&local, u64::MAX - 2).unwrap().2.unwrap();
        assert_eq!(body["request_id"], "auto_2");
        local
            .append("t", "push_report", json!({"ended":u64::MAX - 2}), None)
            .unwrap();
        // Archived: nothing.
        turn(
            &mut local,
            "t",
            "p7",
            "completed",
            json!({"ended":u64::MAX - 1,"push":"Quiet run"}),
        );
        local
            .append("t", "archive", json!({"archived":true,"self":true}), None)
            .unwrap();
        assert!(next_push(&local, u64::MAX - 1).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A turn that ended with background tasks still running says so in its report, from its receipt: a retry after
    /// they finished still does (F#8425). Others send no such field, as on main.
    #[test]
    fn a_report_says_its_turn_ended_with_background_tasks_running() {
        let dir = std::env::temp_dir().join(format!("cloudroom-bg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s","command":"start","state":"completed","input":{"parent_thread":"thr_p"}});
        local.append("kid", "receipt", start, None).unwrap();
        for (id, input) in [
            ("p1", json!({"ended":1,"background":true})),
            ("p2", json!({"ended":2})),
        ] {
            let receipt =
                json!({"request_id":id,"command":"prompt","state":"completed","input":input});
            local.append("kid", "receipt", receipt, None).unwrap();
        }
        let mut sent = vec![];
        while let Some((_, turn, body, _)) = next_report(&local, 10) {
            sent.push((turn.clone(), body.get("background").cloned()));
            let done = json!({"request_id":turn});
            local.append("kid", "parent_report", done, None).unwrap();
        }
        assert_eq!(
            sent,
            [
                ("p1".to_owned(), Some(json!(true))),
                ("p2".to_owned(), None)
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #217: a turn the child's harness began itself reports at once if it failed. One that replied waits until the
    /// child is quiet; then only the newest reports, also once later replies pushed it out of the cache and after a
    /// restart, unless a newer prompt's answer went first. An empty one, or one from before the update (no `report`
    /// mark), never does. Nothing reports twice, and reports go in the order their turns ended.
    #[test]
    fn a_child_reports_its_own_turns_once_when_quiet_but_not_empty_or_old_ones() {
        let dir = std::env::temp_dir().join(format!("cloudroom-auto-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s","command":"start","state":"completed","input":{"parent_thread":"thr_p"}});
        local.append("kid", "receipt", start, None).unwrap();
        let turn = |local: &mut Local, id: &str, input: Value, error: Option<&str>, text: &str| {
            if !text.is_empty() {
                let reply = json!({"request_id":id,"text":text});
                local.append("kid", "child_reply", reply, None).unwrap();
            }
            let command = if id.starts_with("auto") {
                "auto"
            } else {
                "prompt"
            };
            let state = if error.is_some() {
                "failed"
            } else {
                "completed"
            };
            let receipt = json!({"request_id":id,"command":command,"state":state,"input":input,"error":error});
            local.append("kid", "receipt", receipt, None).unwrap();
        };
        let ended = |at: u64, replied: bool| json!({"report":true,"ended":at,"replied":replied});
        let failed = json!({"report":true,"ended":2});
        turn(&mut local, "p1", json!({"ended":1}), None, "");
        turn(&mut local, "auto_old", json!({}), None, "old news");
        turn(&mut local, "auto_failed", failed, Some("boom"), "");
        turn(
            &mut local,
            "auto_check",
            ended(3, true),
            None,
            "still running",
        );
        turn(
            &mut local,
            "auto_final",
            ended(4, true),
            None,
            "Final report",
        );
        // An empty wake after it reports nothing, but the child isn't quiet until it ended.
        turn(&mut local, "auto_empty", ended(5, false), None, "");
        let mut sent = vec![];
        let mut send = |local: &mut Local, now: u64| {
            while let Some((_, turn, body, _)) = next_report(local, now) {
                sent.push((
                    turn.clone(),
                    body["reply"].as_str().unwrap_or_default().to_owned(),
                ));
                let done = json!({"request_id":turn});
                local.append("kid", "parent_report", done, None).unwrap();
            }
        };
        let quiet = 5 + super::super::children::QUIET_MS;
        send(&mut local, quiet - 1);
        let waiting = owed(&local.sessions["kid"]).count();
        assert_eq!(waiting, 1, "only the newest self-started turn waits");
        send(&mut local, quiet);
        turn(
            &mut local,
            "auto_later",
            ended(6, true),
            None,
            "Done at last",
        );
        for n in 0..8 {
            let reply = json!({"request_id":format!("other{n}"),"text":"x"});
            local.append("kid", "child_reply", reply, None).unwrap();
        }
        for _ in 0..2 {
            drop(local);
            local = Local::open(&dir).unwrap();
            send(&mut local, u64::MAX);
        }
        // A held one is moot once a newer prompt's answer ends: the parent hears only the answer.
        turn(
            &mut local,
            "auto_moot",
            ended(7, true),
            None,
            "still running",
        );
        let p2 = json!({"request_id":"p2","command":"prompt","state":"accepted","input":{}});
        local.append("kid", "receipt", p2, None).unwrap();
        local.finish_receipt("kid", "p2", "completed").unwrap();
        send(&mut local, u64::MAX);
        let sent: Vec<_> = sent.iter().map(|(t, r)| (t.as_str(), r.as_str())).collect();
        // `auto_failed` never reports: later turns completed before it went (F#6649).
        let expected = [
            ("p1", ""),
            ("auto_final", "Final report"),
            ("auto_later", ""),
            ("p2", ""),
        ];
        assert_eq!(sent, expected);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// #1395: a reply that repeats the one the parent last got is marked reported, unsent, for good: not after more
    /// replies than the cache keeps, a restart, or an archive. A parent's message, a new reply, and the reply after a
    /// failure always report; so does a new result the child repeats in its own turns. A failure with the same cause
    /// as the last one reported doesn't, unless the parent sent it after that crash (#700).
    #[test]
    fn a_child_repeating_its_last_reply_reports_once() {
        let dir = std::env::temp_dir().join(format!("cloudroom-repeats-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s","command":"start","state":"completed","input":{"parent_thread":"thr_p"}});
        local.append("kid", "receipt", start, None).unwrap();
        let turn = |local: &mut Local, id: &str, input: Value, text: &str| {
            let command = if id.starts_with("auto") {
                "auto"
            } else {
                "prompt"
            };
            let (state, error) = if text.is_empty() {
                ("failed", json!("boom"))
            } else {
                ("completed", json!(null))
            };
            if !text.is_empty() {
                let reply = json!({"request_id":id,"text":text});
                local.append("kid", "child_reply", reply, None).unwrap();
            }
            let receipt = json!({"request_id":id,"command":command,"state":state,"input":input,"error":error});
            local.append("kid", "receipt", receipt, None).unwrap();
        };
        // As `watch_reports` does: send each due turn and remember its reply, or mark a repeat reported.
        let send = |local: &mut Local| {
            let mut sent = vec![];
            while let Some((_, turn, _, key)) = next_report(local, u64::MAX) {
                let data = match key {
                    Some(key) => {
                        sent.push(turn.clone());
                        json!({"request_id":turn,"reply":key})
                    }
                    None => json!({"request_id":turn}),
                };
                local.append("kid", "parent_report", data, None).unwrap();
            }
            sent
        };
        turn(&mut local, "p0", json!({}), "No change.");
        assert_eq!(send(&mut local), ["p0"]);
        for n in 1..=10 {
            turn(&mut local, &format!("p{n}"), json!({}), " No   change.\n");
            assert!(send(&mut local).is_empty(), "repeat {n} reported");
        }
        drop(local);
        local = Local::open(&dir).unwrap();
        assert!(
            send(&mut local).is_empty(),
            "a restart brings a repeat back"
        );
        // Each turn ends and reports before the next starts, as they do.
        let mut sent = vec![];
        for (id, input, text) in [
            ("p_told", json!({"from_parent":true}), "No change."),
            ("p_sent", json!({"sender_thread_id":"thr_p"}), "No change."),
            ("p_other", json!({"sender_thread_id":"thr_x"}), "No change."),
            ("p_fail", json!({"ended":1000}), ""),
            // The same crash ended the parent's queued prompt too: it reports once (#700).
            ("p_crash", json!({"from_parent":true,"ended":1500}), ""),
            // A prompt the parent sent later that fails alike still reports.
            ("p_resend", json!({"from_parent":true,"ended":9000}), ""),
            ("p_back", json!({}), "No change."),
            ("p_new", json!({}), "Shipped."),
        ] {
            turn(&mut local, id, input, text);
            sent.extend(send(&mut local));
        }
        assert_eq!(
            sent,
            ["p_told", "p_sent", "p_fail", "p_resend", "p_back", "p_new"]
        );
        // Its own turns repeating a new result: the newest reports it once the child is quiet.
        turn(
            &mut local,
            "auto_1",
            json!({"report":true,"ended":1,"replied":true}),
            "Build failed",
        );
        turn(
            &mut local,
            "auto_2",
            json!({"report":true,"ended":2,"replied":true}),
            "Build failed",
        );
        assert_eq!(send(&mut local), ["auto_2"]);
        turn(&mut local, "p_last", json!({}), "Build failed");
        assert!(send(&mut local).is_empty());
        // Antigravity's quota failure again, with only its countdown moved, reports once (#3995).
        for (id, reset, reported) in [("q1", "93h21m5s", true), ("q2", "93h 16m2s", false)] {
            let error = format!(
                "{} Antigravity said: Individual quota reached. Resets in {reset}.",
                crate::runtime::antigravity::QUOTA_USED_UP
            );
            let receipt = json!({"request_id":id,"command":"prompt","state":"failed","input":{},"error":error});
            local.append("kid", "receipt", receipt, None).unwrap();
            assert_eq!(send(&mut local).len(), usize::from(reported), "{id}");
        }
        local.append("kid", "archive", json!({}), None).unwrap();
        assert!(
            unreported(&local.sessions["kid"]).is_empty(),
            "an archive brings a repeat back"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A self-pin sets `session.pinned` and queues one website report carrying its stable `at` timestamp for main
    /// threads, while shared-sandbox children stay local to their session snapshot.
    #[test]
    fn a_pin_sets_session_pinned_and_reports_a_stable_timestamp_for_main_only() {
        let dir = std::env::temp_dir().join(format!("cloudroom-pin-report-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = |parent: Option<&str>| json!({"request_id":"s","command":"start","state":"completed","input":{"parent_session":parent}});
        local.append("main", "receipt", start(None), None).unwrap();
        local
            .append("kid", "receipt", start(Some("main")), None)
            .unwrap();
        let pin = json!({"pinned": true, "at": 1795290000123_u64, "wake": "0123456789abcdef"});
        local.append("main", "pin", pin.clone(), None).unwrap();
        local.append("kid", "pin", pin, None).unwrap();
        assert!(local.sessions["main"].pinned);
        assert!(local.sessions["kid"].pinned);
        let (session, report) = next_thread_report(&local).expect("main pin report");
        assert_eq!(session, "main");
        assert_eq!(report["kind"], "pinned");
        assert_eq!(report["value"], true);
        assert_eq!(report["at"], 1795290000123_u64);
        assert!(local.sessions["kid"].thread_reports.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A failed try is shown as its status in fixed words, never the website's own text (#1957).
    #[test]
    fn a_start_failure_shows_only_fixed_words() {
        let leaky = "upload failed: getaddrinfo ENOTFOUND internal-storage fd00::1:443 Bearer abcdefghijklmnopqrstuv";
        let shown = try_failure(&ApiError::Status(502, leaky.into()));
        assert_eq!(shown, "HTTP 502, a step of its setup failed");
        let shown = try_failure(&ApiError::Network("dns error: storage.example".into()));
        assert_eq!(shown, "the website could not be reached");
    }

    /// An in-flight report never shows a child its parent archived again: a taken archive holds against the reports
    /// it named, a queued one against any while it may still land. Also after a restart.
    #[test]
    fn a_report_in_flight_never_shows_an_archived_child_again() {
        let dir = std::env::temp_dir().join(format!("cloudroom-late-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let archive = |late: Value| json!({"child":"thr_kid","state":"archived","late":late});
        local
            .append("taken", "child_state", archive(json!(["r1"])), None)
            .unwrap();
        local
            .append("nothing_late", "child_state", archive(json!([])), None)
            .unwrap();
        local
            .append("queued", "child_state", archive(Value::Null), None)
            .unwrap();
        for _ in 0..2 {
            let now = crate::observability::now_ms();
            let holds = |id: &str, request: &str, now: u64| {
                holds_archive(&local.sessions[id], "thr_kid", request, now)
            };
            assert!(holds("taken", "r1", now) && !holds("taken", "r2", now));
            assert!(!holds("nothing_late", "r1", now));
            assert!(holds("queued", "r1", now) && holds("queued", "r2", now));
            assert!(!holds("queued", "r1", now + ARCHIVING_MS));
            drop(local);
            local = Local::open(&dir).unwrap();
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A child this thread archived stays archived while the website still lists it as asleep (#1430), but not once
    /// that archive is old: the user may have restored it.
    #[test]
    fn a_child_archived_here_stays_hidden_while_its_archive_is_queued() {
        assert_eq!(shown("asleep", Some("archived"), false, true), "archived");
        assert_eq!(shown("asleep", Some("archived"), false, false), "asleep");
        assert_eq!(shown("asleep", Some("replied"), false, false), "asleep");
    }

    /// `room-cli thread queue list|clear` (#4950): only pending follow-ups show, without Cloudroom's own instructions;
    /// the first prompt, a teleport handoff, the running prompt and a cancelled one never do.
    #[test]
    fn queue_lists_only_pending_follow_ups_without_hidden_instructions() {
        let receipt = |id: &str, input: Value| super::super::Receipt {
            request_id: id.into(),
            command: "prompt".into(),
            input,
            state: "accepted".into(),
            model: None,
            provider: None,
            workspace: None,
            error: None,
        };
        let mut session = Session {
            first_prompt: Some("first".into()),
            current_request: Some("running".into()),
            queue: ["first", "handoff", "running", "follow", "follow", "long"]
                .map(String::from)
                .to_vec(),
            ..Session::default()
        };
        for (id, input) in [
            ("first", json!({"text": "start"})),
            (
                "handoff",
                json!({"text": "moved", "teleport_handoff": true}),
            ),
            ("running", json!({"text": "busy"})),
            (
                "follow",
                json!({"text": "next<cloudroom_custom_instructions>secret</cloudroom_custom_instructions>", "sent": 7}),
            ),
            ("long", json!({"text": "x".repeat(4_001)})),
        ] {
            session.receipts.insert(id.into(), receipt(id, input));
        }
        let listed = session_queue_json(&session);
        let items = listed["queuedMessages"].as_array().unwrap();
        assert_eq!(items.len(), 2, "{listed}");
        assert_eq!(items[0]["id"], "follow");
        assert_eq!(items[0]["text"], "next");
        assert_eq!(items[0]["createdAt"], 7);
        assert_eq!(items[0].get("truncated"), None);
        // #6106: a clipped message says so, and so does the list.
        assert_eq!(items[1]["text"], format!("{}…", "x".repeat(3_999)));
        assert_eq!(items[1]["truncated"], true);
        assert_eq!(listed["truncated"], true);
        assert!(is_protected_prompt(&session, "first"));
        assert!(is_protected_prompt(&session, "handoff"));
        assert!(!is_queued_follow_up(&session, "running"));
    }

    #[test]
    fn self_archive_waits_for_the_turn_report_only_with_a_remote_parent() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-archive-report-{}", std::process::id()));
        for parent in [None, Some("thr_p")] {
            let _ = std::fs::remove_dir_all(&dir);
            let mut local = Local::open(&dir).unwrap();
            let start = json!({"request_id":"s","command":"start","state":"completed","input":{"parent_thread":parent}});
            let turn = json!({"request_id":"p","command":"prompt","state":"completed","input":{}});
            let running = json!({"state":"running","request_id":"p"});
            let archive = json!({"archived":true,"self":true,"wake":"w"});
            local.append("main", "receipt", start, None).unwrap();
            local.append("main", "state", running, None).unwrap();
            local.append("main", "archive", archive, None).unwrap();
            local.append("main", "receipt", turn, None).unwrap();
            local
                .append("main", "state", json!({"state":"idle"}), None)
                .unwrap();
            if parent.is_some() {
                assert!(next_thread_report(&local).is_none());
                let (_, turn, _, _) = next_report(&local, 0).unwrap();
                local
                    .append("main", "parent_report", json!({"request_id":turn}), None)
                    .unwrap();
            }
            assert_eq!(next_thread_report(&local).unwrap().1["kind"], "archived");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn self_archive_reports_with_held_hard_queue_prompt_once_turn_ends() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-self-archive-hq-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s","command":"start","state":"completed","input":{}});
        local.append("main", "receipt", start, None).unwrap();
        let hard = json!({"request_id":"h1","command":"prompt","state":"accepted","input":{"text":"later","hard_queue":true}});
        local.append("main", "receipt", hard, None).unwrap();
        local
            .append(
                "main",
                "state",
                json!({"state":"running","request_id":"p1"}),
                None,
            )
            .unwrap();
        local
            .append(
                "main",
                "archive",
                json!({"archived":true,"self":true,"wake":"w1"}),
                None,
            )
            .unwrap();
        // While the turn itself is still active, self-archive waits for the turn to end.
        assert!(next_thread_report(&local).is_none());
        // Once the turn ends and the session is idle, a held Hard Queue prompt must not block reporting self-archive.
        local
            .append("main", "state", json!({"state":"idle"}), None)
            .unwrap();
        let (sid, report) = next_thread_report(&local).expect("archive report due");
        assert_eq!(sid, "main");
        assert_eq!(report["kind"], "archived");
        assert_eq!(report["wake"], "w1");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
