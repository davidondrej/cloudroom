//! Which computer runs a Mac command when the user has several (#232). Every computer with Mac access on asks this
//! sandbox for jobs, but only one is paired. When two or more ask, the user picks one in the chat: Core writes a
//! `computer_pick` record, the app shows a card, and its answer pins the pairing to that computer.
use super::{Failure, Mac, Result, conflict};
use crate::{preview::Peer, session::Manager};
use axum::{
    Json, Router,
    extract::{Path as RoutePath, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::oneshot;

/// Helpers that aren't paired ask for jobs about every 30 s, so one seen this recently is online with access on.
const ONLINE: Duration = Duration::from_secs(90);
/// How long an app has to take the record before the command runs as it would without the card.
const UNSEEN: Duration = Duration::from_secs(10);
/// How long the card waits for the user, like Ask first's pop-up.
const ANSWER: Duration = Duration::from_secs(5 * 60);
/// A pick without Remember still covers commands that follow within this time, such as a big copy's pieces.
const ONE_TASK: Duration = Duration::from_secs(60);
/// How long a command waits for the picked computer to pair and connect.
pub(super) const PICKED: Duration = Duration::from_secs(45);
/// Record streams from apps that can show the card send this header. Older apps can't, so they never get asked.
pub(crate) const HEADER: &str = "x-cloudroom-computer-pick";

struct Seen {
    name: Option<String>,
    os: Option<String>,
    at: Instant,
}
struct Pending {
    session: String,
    devices: Vec<String>,
    reply: oneshot::Sender<Answer>,
    sent: Option<oneshot::Sender<()>>,
}
#[derive(Default)]
pub struct Picks {
    seen: Mutex<BTreeMap<String, Seen>>,
    pending: Mutex<HashMap<String, Pending>>,
    /// Open record streams per session from apps that show the card.
    streams: Mutex<HashMap<String, usize>>,
    /// The user ticked Remember for the pinned computer.
    remember: AtomicBool,
    next: AtomicU64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Answer {
    /// The short ID of the picked computer; none means Don't run.
    computer: Option<String>,
    #[serde(default)]
    remember: bool,
}

impl Picks {
    /// A helper asked for jobs, so its computer is online with Mac access on.
    pub(super) fn seen(&self, device: &str, name: Option<&str>, os: Option<&str>) {
        let mut seen = self.seen.lock().unwrap();
        seen.retain(|_, s| s.at.elapsed() < ONLINE);
        seen.insert(
            device.to_owned(),
            Seen {
                name: name.map(str::to_owned),
                os: os.map(str::to_owned),
                at: Instant::now(),
            },
        );
    }
    /// A record stream sent this `computer_pick` record to an app that shows the card.
    pub(crate) fn sent(&self, id: &str) {
        if let Some(sent) = (self.pending.lock().unwrap())
            .get_mut(id)
            .and_then(|p| p.sent.take())
        {
            let _ = sent.send(());
        }
    }
}

/// Counts one open record stream that shows the card, while it lives.
pub(crate) struct Stream(Arc<Manager>, String);
impl Stream {
    pub(crate) fn open(
        manager: Arc<Manager>,
        session: String,
        headers: &HeaderMap,
    ) -> Option<Self> {
        if !headers.contains_key(HEADER) {
            return None;
        }
        *(manager.mac.pick.streams.lock().unwrap())
            .entry(session.clone())
            .or_default() += 1;
        Some(Self(manager, session))
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        let mut streams = self.0.mac.pick.streams.lock().unwrap();
        if let Some(count) = streams.get_mut(&self.1) {
            *count -= 1;
            if *count == 0 {
                streams.remove(&self.1);
            }
        }
    }
}

/// Closes the card when the request ends, also when the waiting command goes away.
struct Open<'a> {
    m: &'a Manager,
    session: String,
    id: String,
}
impl Drop for Open<'_> {
    fn drop(&mut self) {
        self.m.mac.pick.pending.lock().unwrap().remove(&self.id);
        let closed = json!({"id":self.id,"state":"closed"});
        let _ = self.m.note(&self.session, "computer_pick", closed);
    }
}

/// Computers online with Mac access on: the connected helper, and every helper that asked for jobs recently.
fn online(mac: &Mac) -> Vec<(String, Option<String>, Option<String>)> {
    let mut list: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
    if let Some(device) = (mac.helper.lock().unwrap())
        .as_ref()
        .filter(|h| !h.stale)
        .map(|h| h.device.clone())
    {
        let os = (mac.os.lock().unwrap())
            .clone()
            .filter(|(d, _)| *d == device);
        list.insert(device.clone(), (mac.name_of(&device), os.map(|(_, os)| os)));
    }
    for (device, seen) in mac.pick.seen.lock().unwrap().iter() {
        if seen.at.elapsed() < ONLINE {
            list.entry(device.clone())
                .or_insert((seen.name.clone(), seen.os.clone()));
        }
    }
    list.into_iter().map(|(d, (n, o))| (d, n, o)).collect()
}

/// What the card says the agent wants to do.
fn summary(run: &super::Run) -> (&'static str, String) {
    let (kind, text) = match (&run.copy, run.computer_use) {
        (Some(copy), _) => ("push", format!("{} → {}", copy.name, copy.to)),
        (None, true) => ("computer_use", "control apps on the computer".to_owned()),
        (None, false) => ("run", run.command.clone()),
    };
    (
        kind,
        text.chars()
            .filter(|c| !c.is_control() || *c == '\n')
            .take(300)
            .collect(),
    )
}

/// Before a Mac command: when two or more computers could run it, asks the user which one and pins the pairing to it.
/// Some(wait) when the pairing moved and the command should wait that long for the picked computer. None runs the
/// command as before: one computer, a pick that still holds, or no app that can show the card.
pub(super) async fn choose(m: &Manager, peer: Peer, run: &super::Run) -> Result<Option<Duration>> {
    let mac = &m.mac;
    let online = online(mac);
    if let Some(pinned) = m.previews.pinned() {
        if online.iter().any(|(d, _, _)| *d == pinned) {
            let recent = (mac.ended.lock().unwrap()).is_some_and(|at| at.elapsed() < ONE_TASK)
                || mac.waiting.load(Ordering::Relaxed) > 1;
            if mac.pick.remember.load(Ordering::Relaxed) || recent {
                return Ok(None);
            }
        } else if online.len() < 2 {
            // The picked computer is gone and only one is left: no choice to make.
            m.previews.pin(None);
            return Ok(None);
        }
    }
    if online.len() < 2 {
        return Ok(None);
    }
    let Some(session) = peer
        .1
        .and_then(|pid| m.harness_session(&crate::secrets::ancestors(pid)))
        .filter(|s| mac.pick.streams.lock().unwrap().contains_key(s))
    else {
        return Ok(None);
    };
    let id = format!(
        "pick-{}-{}",
        mac.run,
        mac.pick.next.fetch_add(1, Ordering::Relaxed)
    );
    let (reply, answer) = oneshot::channel();
    let (sent, seen) = oneshot::channel();
    mac.pick.pending.lock().unwrap().insert(
        id.clone(),
        Pending {
            session: session.clone(),
            devices: online.iter().map(|(d, _, _)| d.clone()).collect(),
            reply,
            sent: Some(sent),
        },
    );
    let _open = Open {
        m,
        session: session.clone(),
        id: id.clone(),
    };
    let (kind, command) = summary(run);
    let computers: Vec<Value> = online
        .iter()
        .map(|(d, name, os)| json!({"id":short(d),"name":name,"os":os}))
        .collect();
    let open = json!({"id":id,"state":"open","kind":kind,"command":command,"write":run.write,"computers":computers});
    if m.note(&session, "computer_pick", open).is_err()
        || tokio::time::timeout(UNSEEN, seen).await.is_err()
    {
        return Ok(None);
    }
    let answer = match tokio::time::timeout(ANSWER, answer).await {
        Ok(Ok(answer)) => answer,
        _ => {
            return Err(conflict(
                "The user didn't pick which computer runs this. Continue cloud work and ask them, or try again later.",
            ));
        }
    };
    let Some(device) = answer
        .computer
        .and_then(|picked| online.into_iter().find(|(d, _, _)| short(d) == picked))
        .map(|(d, _, _)| d)
    else {
        return Err(conflict(
            "The user chose not to run this on their computer. Continue without it.",
        ));
    };
    mac.pick.remember.store(answer.remember, Ordering::Relaxed);
    if let Some(from) = m.previews.pin(Some(&device)) {
        mac.moved(from);
    }
    // The Mac app the user is on connects at once; another computer on its next try, within about 30 s.
    mac.check.store(true, Ordering::Relaxed);
    let connected = (mac.helper.lock().unwrap())
        .as_ref()
        .is_some_and(|h| h.device == device);
    Ok((!connected).then_some(PICKED))
}

/// The card names each computer by the start of its helper device ID, enough to tell one account's computers apart.
fn short(device: &str) -> String {
    device.chars().take(12).collect()
}

pub(super) fn routes() -> Router<Arc<Manager>> {
    Router::new().route("/v1/sessions/{id}/computer/{request}", post(answer))
}

/// The app's answer to the card. Only apps reach this route: it needs Core's token, which agents never get.
async fn answer(
    State(m): State<Arc<Manager>>,
    RoutePath((session, id)): RoutePath<(String, String)>,
    Json(input): Json<Answer>,
) -> std::result::Result<impl IntoResponse, Failure> {
    let mut pending = m.mac.pick.pending.lock().unwrap();
    let known = pending.get(&id).is_some_and(|p| {
        p.session == session
            && input
                .computer
                .as_ref()
                .is_none_or(|c| p.devices.iter().any(|d| short(d) == *c))
    });
    if !known {
        return Err(Failure(
            StatusCode::NOT_FOUND,
            "Unknown or expired computer pick".into(),
        ));
    }
    let _ = pending.remove(&id).unwrap().reply.send(input);
    Ok((StatusCode::ACCEPTED, Json(json!({"accepted":true}))))
}
