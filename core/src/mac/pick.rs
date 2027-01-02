//! Which computer runs a Mac command when the user has several (#232). Every computer with Mac access on asks this
//! sandbox for jobs (holding a standby stream when unpaired), and only one is paired. Before asking the user, Core
//! probes each candidate so closed or unreachable computers drop out on their own.
use super::{Failure, Result, conflict};
use crate::{
    preview::{Peer, Remembered},
    session::Manager,
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, Path as RoutePath, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::oneshot;

/// Older unpaired helpers without standby SSE ask for jobs every 30 s, so one seen this recently counts as online.
pub(super) const ONLINE: Duration = Duration::from_secs(90);
/// How long `choose` waits for each candidate computer to answer a live probe before dropping it as unreachable.
const PROBE: Duration = Duration::from_millis(if cfg!(test) { 250 } else { 2500 });
/// How long an app has to take the record before the command runs as it would without the card.
const UNSEEN: Duration = Duration::from_secs(10);
/// How long the card waits for the user, like Ask first's pop-up.
pub(super) const ANSWER: Duration = Duration::from_secs(5 * 60);
/// A pick without Remember still covers commands that follow within this time, such as a big copy's pieces.
const ONE_TASK: Duration = Duration::from_secs(60);
/// How long a command waits for the picked computer to pair and connect.
pub(super) const PICKED: Duration = Duration::from_secs(45);
/// How long a command waits for a remembered computer that isn't online, as after a Wi-Fi change or a closed lid.
/// Tests wait 2 s.
const BACK: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 30 });
/// Record streams from apps that can show the card send this header. Older apps can't, so they never get asked.
pub(crate) const HEADER: &str = "x-cloudroom-computer-pick";
/// Record streams from apps that can show the thread Mac-access card send this header.
pub(crate) const MAC_ASK_HEADER: &str = "x-cloudroom-mac-access-ask";
/// Record streams from Desktop and Mobile PWA clients that show the full-access unlock card send this header.
pub(crate) const UNLOCK_ASK_HEADER: &str = "x-cloudroom-access-unlock";

struct Pending {
    session: String,
    devices: Vec<String>,
    reply: oneshot::Sender<Answer>,
    sent: Option<oneshot::Sender<()>>,
}
struct AskPending {
    session: String,
    /// It asks for access to a computer, not to unlock something else, such as a deploy.
    mac: bool,
    kind: &'static str,
    reply: oneshot::Sender<bool>,
    sent: Option<oneshot::Sender<()>>,
}
#[derive(Default)]
pub struct Picks {
    pending: Mutex<HashMap<String, Pending>>,
    /// Open record streams per session from apps that show the card.
    streams: Mutex<HashMap<String, usize>>,
    ask_pending: Mutex<HashMap<String, AskPending>>,
    /// Open record streams per session from apps that show the legacy thread Mac-access card.
    ask_streams: Mutex<HashMap<String, usize>>,
    /// Open record streams per session from apps/PWAs that show the unified thread full-access unlock card.
    unlock_streams: Mutex<HashMap<String, usize>>,
    /// Serializes interactive Mac-access cards so concurrent commands share one ask.
    ask_lock: tokio::sync::Mutex<()>,
    ask_gen: AtomicU64,
    ask_granted: AtomicBool,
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
/// The app also answers no by itself, with no card, for a thread that can't be unlocked (`followAccessUnlock` in
/// computer-picks.ts), and Core can't tell the two apart.
const NOT_GIVEN: &str = "This thread did not get that access. Either the user said no on the card in the chat, or Cloudroom refused without asking them, as it does for a security scan or a thread in a named Cloud environment. Do not assume the user said no. Continue without it.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MacAccessAnswer {
    allowed: bool,
}

impl Picks {
    /// A computer pick or Mac-access card for this session still waits on the user.
    pub(crate) fn has_pending(&self, session: &str) -> bool {
        let picks = self
            .pending
            .lock()
            .unwrap()
            .values()
            .any(|p| p.session == session);
        picks || (self.ask_pending.lock().unwrap().values()).any(|p| p.session == session)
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
    /// A record stream sent this `mac_access_request` record to an app that shows the card.
    pub(crate) fn ask_sent(&self, id: &str) {
        if let Some(sent) = (self.ask_pending.lock().unwrap())
            .get_mut(id)
            .and_then(|p| p.sent.take())
        {
            let _ = sent.send(());
        }
    }
    #[cfg(test)]
    pub(crate) fn answer_for_test(&self, session: &str, id: &str, allowed: bool) -> bool {
        let mut pending = self.ask_pending.lock().unwrap();
        if !pending.get(id).is_some_and(|p| p.session == session) {
            return false;
        }
        pending.remove(id).unwrap().reply.send(allowed).is_ok()
    }
}

/// Counts one open record stream that shows computer-pick, legacy Mac-access, and/or full-access unlock cards.
pub(crate) struct Stream(Arc<Manager>, String, bool, bool, bool);
impl Stream {
    pub(crate) fn open(
        manager: Arc<Manager>,
        session: String,
        headers: &HeaderMap,
    ) -> Option<Self> {
        let pick = headers.contains_key(HEADER);
        let ask = headers.contains_key(MAC_ASK_HEADER);
        let unlock = headers.contains_key(UNLOCK_ASK_HEADER);
        if !pick && !ask && !unlock {
            return None;
        }
        if pick {
            *(manager.mac.pick.streams.lock().unwrap())
                .entry(session.clone())
                .or_default() += 1;
        }
        if ask {
            *(manager.mac.pick.ask_streams.lock().unwrap())
                .entry(session.clone())
                .or_default() += 1;
        }
        if unlock {
            *(manager.mac.pick.unlock_streams.lock().unwrap())
                .entry(session.clone())
                .or_default() += 1;
        }
        Some(Self(manager, session, pick, ask, unlock))
    }
    pub(crate) fn shows_picks(&self) -> bool {
        self.2
    }
    pub(crate) fn shows_mac_ask(&self) -> bool {
        self.3
    }
    pub(crate) fn shows_unlock_ask(&self) -> bool {
        self.4
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        let dec = |map: &Mutex<HashMap<String, usize>>| {
            let mut streams = map.lock().unwrap();
            if let Some(count) = streams.get_mut(&self.1) {
                *count -= 1;
                if *count == 0 {
                    streams.remove(&self.1);
                }
            }
        };
        if self.2 {
            dec(&self.0.mac.pick.streams);
        }
        if self.3 {
            dec(&self.0.mac.pick.ask_streams);
        }
        if self.4 {
            dec(&self.0.mac.pick.unlock_streams);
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

struct AskOpen<'a> {
    m: &'a Manager,
    session: String,
    id: String,
    kind: &'static str,
}
impl Drop for AskOpen<'_> {
    fn drop(&mut self) {
        self.m.mac.pick.ask_pending.lock().unwrap().remove(&self.id);
        let closed = json!({"id":self.id,"state":"closed"});
        let _ = self.m.note(&self.session, self.kind, closed);
    }
}

/// Probes every candidate in parallel so sleeping or proxy-held computers drop out before the card shows.
pub(super) async fn probe_online(m: &Arc<Manager>, candidates: Vec<Candidate>) -> Vec<Candidate> {
    let mut checks = tokio::task::JoinSet::new();
    for item in candidates {
        let m = m.clone();
        checks.spawn(async move { m.mac.probe(&item.0, PROBE, false).await.map(|_| item) });
    }
    let mut live = Vec::new();
    while let Some(res) = checks.join_next().await {
        if let Ok(Some(item)) = res {
            live.push(item);
        }
    }
    // Probe installations separately first. One sleeping helper must not hide a live one on the same computer.
    group(m, &mut live);
    live
}

type Candidate = (String, Option<String>, Option<String>);

/// Use the installation sending prompts, then the paired one. The original pick breaks remaining ties.
fn group(m: &Manager, live: &mut Vec<Candidate>) {
    let using = m.mac.using.lock().unwrap().clone();
    let paired = m.previews.paired_device();
    let remembered = m.previews.remembered();
    live.sort_by_key(|(id, _, _)| {
        (
            using.as_ref() != Some(id),
            paired.as_ref() != Some(id),
            remembered.as_ref().is_none_or(|p| p.device != *id),
            id.clone(),
        )
    });
    let devices = m.mac.devices.lock().unwrap();
    let mut seen = std::collections::HashSet::new();
    live.retain(|(id, _, _)| {
        devices
            .get(id)
            .and_then(|d| d.computer.as_ref())
            .is_none_or(|tag| seen.insert(tag))
    });
}

/// Find the installation representing this computer, including after a restart with only another app online.
fn representative(m: &Manager, pick: &Remembered, choices: &[Candidate]) -> Option<String> {
    let devices = m.mac.devices.lock().unwrap();
    let tag = |id: &str| devices.get(id).and_then(|d| d.computer.as_ref());
    let computer = pick.computer();
    choices
        .iter()
        .find(|(id, _, _)| {
            id == &pick.device || (computer.is_some() && tag(id) == computer.as_ref())
        })
        .map(|(id, _, _)| id.clone())
}

/// What the card says the agent wants to do.
fn summary(run: &super::Run) -> (&'static str, String) {
    let (kind, text) = match (&run.copy, run.computer_use, run.browser_setup) {
        (Some(copy), _, _) => ("push", format!("{} → {}", copy.name, copy.to)),
        (None, true, true) => (
            "computer_use",
            "set up background browser control on the computer".to_owned(),
        ),
        (None, true, false) => ("computer_use", "control apps on the computer".to_owned()),
        (None, false, _) => ("run", run.command.clone()),
    };
    (
        kind,
        text.chars()
            .filter(|c| !c.is_control() || *c == '\n')
            .take(300)
            .collect(),
    )
}

/// A fresh sandbox's helpers connect as their computers find it: the app that woke it tells its own helper at once,
/// the others check within a minute (#3578). So a try that began at `began` waits, within `attach`'s one deadline, for
/// the computer whose app sent this Core a prompt, unless it held a stream before, its app says it can't connect, or a
/// computer got chosen. It or the card decides, never whichever helper came first; one computer waits no longer.
async fn user_first(m: &Arc<Manager>, peer: Peer, began: std::time::Instant) {
    let mac = &m.mac;
    let Some(user) = mac.using.lock().unwrap().clone() else {
        return;
    };
    let streamed = || {
        (mac.devices.lock().unwrap())
            .get(&user)
            .is_some_and(|d| d.streamed)
    };
    if !mac.fresh_at(began) {
        return;
    }
    let until = mac.until(began, Duration::ZERO);
    let mut changed = mac.changed.subscribe();
    loop {
        let online = mac.online_devices();
        let chosen = m.previews.remembered().is_some() || m.previews.pinned().is_some();
        let (reason, _) = mac.why_not_connected(Some(&user), false);
        if chosen
            || streamed()
            || online.iter().any(|(id, ..)| *id == user)
            || super::away::code(reason) != super::away::AWAY
        {
            return;
        }
        // Another computer could take it now. With nobody to ask, `home` waits for this one instead (2026-12-17).
        let other = !online.is_empty() || mac.line(None).is_some();
        if (other && askable(m, peer).is_none())
            || std::time::Instant::now() >= until
            || mac.unsupported()
        {
            return;
        }
        // Not every pick touches `changed`.
        let tick = (std::time::Instant::now() + Duration::from_secs(1)).min(until);
        tokio::select! {
            _ = changed.changed() => {},
            _ = tokio::time::sleep_until(tick.into()) => {},
        }
    }
}

/// Before a Mac command: when two or more computers could run it, probes each one and asks the user only if two or
/// more actually answer. Some(wait) when the pairing moved and the command should wait that long for the computer.
/// None runs the command as before: one live computer, a pick that still holds, or no app that can show the card.
pub(super) async fn choose(
    m: &Arc<Manager>,
    peer: Peer,
    run: &super::Run,
    began: std::time::Instant,
) -> Result<Option<Duration>> {
    let mac = &m.mac;
    user_first(m, peer, began).await;
    let mut online = mac.online_devices();
    let remembered = home(m, peer);
    if let Some(pinned) = m.previews.pinned() {
        if online.iter().any(|(d, _, _)| *d == pinned) {
            // With a remembered computer, a plain pick covers only its own task's next step, a big copy's next piece.
            let task = if remembered.is_some() {
                super::GRACE
            } else {
                ONE_TASK
            };
            let recent = (mac.ended.lock().unwrap()).is_some_and(|at| at.elapsed() < task)
                || mac.waiting.load(Ordering::Relaxed) > 1;
            if recent {
                return Ok(None);
            }
        } else if online.len() < 2 && remembered.is_none() {
            // The picked computer is gone and at most one is left: no choice to make.
            m.previews.unpin(&pinned);
            return Ok(None);
        }
    }
    // Nothing guesses a remembered computer is gone (#3007): one that isn't online gets time to come back.
    let away = match &remembered {
        Some(pick) => {
            if let Ok(wait) = returned(m, pick, began).await {
                return Ok(wait);
            }
            // A protected pairing needs a click. An offline computer stays on the card exactly once.
            online = probe_online(m, mac.online_devices()).await;
            if !m.previews.still_remembered(pick) {
                return Ok(None);
            }
            Some(representative(m, pick, &online).unwrap_or_else(|| {
                let id = &pick.device;
                online.push((id.clone(), name(m, id), mac.os_of(id)));
                id.clone()
            }))
        }
        None => {
            if online.len() >= 2 {
                online = probe_online(m, online).await;
                if online.len() < 2 {
                    if let Some(pinned) = m.previews.pinned()
                        && !online.iter().any(|(d, _, _)| *d == pinned)
                    {
                        m.previews.unpin(&pinned);
                    }
                    // If the paired computer failed the probe and only one live standby computer remains, move to it.
                    if let [(only, _, _)] = online.as_slice()
                        && !mac.streaming(only)
                    {
                        let mut moved_from = None;
                        let preferred = || mac.using.lock().unwrap().as_ref() == Some(only);
                        if m.previews.release_for(only, |holder, checked_in| {
                            moved_from = Some(holder.to_owned());
                            // Don't interrupt another command to move between installations.
                            (preferred()
                                && mac.same_computer(holder, only)
                                && !mac.running_on(holder))
                                || mac.may_move(holder, only, checked_in)
                        }) {
                            if let Some(from) = moved_from {
                                mac.moved(from);
                            }
                            mac.wake_standby(only);
                            return Ok(Some(PICKED));
                        }
                        // Another installation can have wider access. Never silently use it instead.
                        if preferred()
                            && let Some(holder) = m.previews.paired_device()
                            && holder != *only
                            && mac.same_computer(&holder, only)
                        {
                            return Err(conflict(
                                "Another Cloudroom installation on this computer holds the connection. Finish its command or close its preview and try again.",
                            ));
                        }
                    }
                }
            }
            None
        }
    };
    // With no card to ask, a remembered computer's command fails as for any offline paired one, naming it. One whose
    // stream is open but went quiet still gets it, as any paired computer's does.
    let unasked = async || match &away {
        Some(device) if !mac.streaming(device) => {
            let started = std::time::Instant::now();
            Err(super::kept_off_or(m, started, || unavailable(m, device)).await)
        }
        _ => Ok(None),
    };
    if online.len() < 2 {
        return unasked().await;
    }
    let Some(session) = askable(m, peer) else {
        return unasked().await;
    };
    // Only a human turn can unlock access after picking a computer.
    if !m.interactive_human_turn(&session)
        && let Some(why) = super::kept_off(m).await
    {
        super::record_refusal(m, "kept_off", began);
        return Err(conflict(why));
    }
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
    let card = Open {
        m,
        session: session.clone(),
        id: id.clone(),
    };
    let (kind, command) = summary(run);
    let open = json!({"id":id,"state":"open","kind":kind,"command":command,"write":run.write,"computers":cards(&online)});
    if m.note(&session, "computer_pick", open).is_err()
        || tokio::time::timeout(UNSEEN, seen).await.is_err()
    {
        // Closed first, as before the access lookup: a late click gets "expired", never an answer nobody reads.
        drop(card);
        return unasked().await;
    }
    // A remembered computer that comes back before the user answers closes the card and runs it, as helpers that
    // didn't wake this sandbox find it within a minute or so. So does a choice made another way (`mac switch`).
    let back = async {
        let mut changed = mac.changed.subscribe();
        loop {
            if let Some(pick) = remembered.clone().or_else(|| m.previews.remembered()) {
                return restore(m, &pick, true).await.unwrap_or_default();
            }
            let _ = changed.changed().await;
        }
    };
    let answer = tokio::select! {
        answer = tokio::time::timeout(ANSWER, answer) => match answer {
            Ok(Ok(answer)) => answer,
            // Nobody answered: the thread waits for its away computer (`away`), as with no card.
            _ if away.is_some() => {
                drop(card);
                return unasked().await;
            }
            _ => {
                return Err(conflict(
                    "The user didn't pick which computer runs this. Continue cloud work and ask them, or try again later. If they name one, run `room-cli mac switch NAME`.",
                ));
            }
        },
        wait = back => return Ok(wait),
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
    Ok(pin(m, &device, answer.remember))
}

/// The computer that takes this thread's commands, on its own job stream, because the user chose it: the remembered
/// pick's installation, or its saved device while it is offline. None without one, or while a plain pick of another
/// computer is pinned for its task. Never another computer: a chosen one that is away means wait, card, or refusal.
pub(super) fn chosen(m: &Manager) -> Option<String> {
    let pick = m.previews.remembered()?;
    let mut live = m.mac.online_devices();
    group(m, &mut live);
    let device = representative(m, &pick, &live).unwrap_or_else(|| pick.device.clone());
    // A plain pick covers only a command under way (`GRACE` included), so `mac status` names the chosen one.
    let pinned = m.previews.pinned().filter(|_| m.mac.waiting() > 0);
    pinned.is_none_or(|p| p == device).then_some(device)
}

/// The computer a command belongs on: the thread's remembered one or, with several around and nobody to ask, the one the
/// user last wrote from.
fn home(m: &Manager, peer: Peer) -> Option<Arc<Remembered>> {
    m.previews.remembered().or_else(|| {
        let used = m.previews.used()?;
        let online = m.mac.online_devices().into_iter().map(|(id, _, _)| id);
        let others = online
            .chain(m.previews.paired_device())
            .any(|id| id != used.device);
        (others && askable(m, peer).is_none()).then_some(used)
    })
}

/// The session behind a command, if an open app can show its user the card. Never during a loop's unattended turn.
fn askable(m: &Manager, peer: Peer) -> Option<String> {
    let session = m.harness_session(&crate::secrets::ancestors(peer.1?))?;
    let shown = || m.mac.pick.streams.lock().unwrap().contains_key(&session);
    (!m.unattended_loop(&session) && shown()).then_some(session)
}

/// Waits for a remembered computer to come back, within the try that began at `began`. On a fresh sandbox as long as
/// `attach`, in the same deadline: its helper finds new ones once a minute.
async fn returned(
    m: &Manager,
    pick: &Arc<Remembered>,
    began: std::time::Instant,
) -> std::result::Result<Option<Duration>, ()> {
    let fresh = !cfg!(test) && m.mac.fresh_at(began);
    let until = if fresh {
        m.mac.until(began, Duration::ZERO)
    } else {
        began + BACK
    };
    (tokio::time::timeout_at(until.into(), restore(m, pick, false)).await).unwrap_or(Err(()))
}

/// `choose` for `mac status`, which runs nothing: how long the remembered computer may take to connect, or the refusal
/// while it is away and nobody can be asked for another one.
pub(super) async fn kept(m: &Manager, peer: Peer) -> Result<Duration> {
    let Some(pick) = home(m, peer) else {
        return Ok(Duration::ZERO);
    };
    match returned(m, &pick, std::time::Instant::now()).await {
        Err(()) if askable(m, peer).is_none() => Err(unavailable(m, &pick.device)),
        back => Ok(back.ok().flatten().unwrap_or_default()),
    }
}

/// While the card is open a protected pairing can become available. Before the card, ask immediately
/// if the computer is online but blocked. A sign-out or another pick ends this wait without restoring it.
async fn restore(
    m: &Manager,
    pick: &Arc<Remembered>,
    card_open: bool,
) -> std::result::Result<Option<Duration>, ()> {
    let mut changed = m.mac.changed.subscribe();
    loop {
        if !m.previews.still_remembered(pick) {
            return Ok(None);
        }
        let mut live = m.mac.online_devices();
        group(m, &mut live);
        if let Some(device) = representative(m, pick, &live) {
            // Its own job stream takes its commands, so the pairing stays. Older helpers have none: it moves.
            if m.mac.line(Some(&device)).is_some() && m.previews.follow(pick) {
                m.mac.touch();
                return Ok(None);
            }
            if m.previews.pinned().as_ref() == Some(&device) && m.mac.streaming(&device) {
                return Ok(None);
            }
            let result = m.previews.restore_pick(pick, &device, |holder| {
                m.mac.using.lock().unwrap().as_deref() == Some(holder) || m.mac.running_on(holder)
            });
            match result {
                Ok(from) => return Ok(wake(m, &device, from)),
                Err(_) if !card_open => return Err(()),
                Err(_) => {}
            }
        }
        tokio::select! {
            _ = changed.changed() => {},
            _ = tokio::time::sleep(Duration::from_secs(1)) => {},
        }
    }
}

/// The usual refusal for an offline paired Mac, naming this thread's own computer (`home`).
pub(super) fn unavailable(m: &Manager, device: &str) -> Failure {
    let saved = || Some(m.previews.awaitable()?.1);
    let name = name(m, device).or_else(saved).map_or_else(
        || " This sandbox uses the computer the user picked for this thread.".to_owned(),
        |name| {
            let noun = super::noun(m.mac.os_of(device).as_deref());
            format!(" This sandbox uses the {noun} \"{name}\".")
        },
    );
    // Online but kept off the pairing by the Mac sending prompts or one with a preview open: not offline.
    if m.mac.online(device) {
        let text = "Mac unavailable: the computer picked for this thread is online, but another computer holds this \
                    sandbox because it sends prompts here or has a preview open. Continue cloud work; the user can \
                    send a prompt from the picked computer, then try again.";
        return Failure(StatusCode::CONFLICT, format!("{text}{name}"));
    }
    // Its own app knows best, such as Mac access turned off.
    let (reason, why) = m.mac.why_not_connected(Some(device), false);
    Failure(super::away::code(reason), format!("{why}{name}"))
}

/// `device`'s name from its helper, else as saved with the user's pick, even if it never connected since a restart.
pub(super) fn name(m: &Manager, device: &str) -> Option<String> {
    let label = || {
        m.previews
            .remembered()
            .filter(|p| p.device == device)?
            .label
            .clone()
    };
    m.mac.name_of(device).or_else(label)
}

/// Pins the pairing to `device`. Some(wait) when the command should wait that long for it to connect.
pub(super) fn pin(m: &Manager, device: &str, remember: bool) -> Option<Duration> {
    let (computer, back) = (m.mac.devices.lock().unwrap().get(device))
        .map(|d| {
            (
                d.computer.clone(),
                d.stream.as_ref().is_some_and(|s| s.back),
            )
        })
        .unwrap_or_default();
    // Only an older helper, online without a job stream, needs the pairing (ADR 20261221-111250).
    let line = m.mac.line(Some(device)).is_some();
    if remember && (line || !m.mac.online(device)) {
        m.previews
            .remember(device, computer, m.mac.name_of(device), back);
        m.mac.touch();
        return (!line).then_some(PICKED);
    }
    let from = m.previews.pin(device, remember, computer);
    wake(m, device, from)
}

fn wake(m: &Manager, device: &str, from: Option<String>) -> Option<Duration> {
    let mac = &m.mac;
    if let Some(from) = from {
        mac.moved(from);
    }
    // Wake a standby stream immediately; older helpers reconnect on their next check.
    mac.wake_standby(device);
    mac.check.store(true, Ordering::Relaxed);
    (!mac.streaming(device)).then_some(PICKED)
}

/// The card names each computer by the start of its helper device ID, enough to tell one account's computers apart.
fn short(device: &str) -> String {
    device.chars().take(12).collect()
}

/// The computers as the card and `mac status` list them.
fn cards(list: &[Candidate]) -> Vec<Value> {
    let card = |(d, name, os): &Candidate| json!({"id":short(d),"name":name,"os":os});
    list.iter().map(card).collect()
}

/// For `mac status`: every computer online, when one is not `current`, so the agent can name it in `mac switch`.
pub(super) fn others(m: &Manager, current: Option<&str>) -> Option<Vec<Value>> {
    let mut live = m.mac.online_devices();
    group(m, &mut live);
    let other = |(id, ..): &Candidate| current != Some(id.as_str());
    live.iter().any(other).then(|| cards(&live))
}

/// `room-cli mac switch NAME`: the computer the user named runs this thread's commands from now on, and its children's.
/// No card: the agent passes on the user's choice (David, 2026-12-20). Answers as `mac status` does.
pub(super) async fn switch(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(input): Json<Value>,
) -> Result<Json<Value>> {
    super::local_auth(&m, peer)?;
    let session = (peer.1).and_then(|pid| m.harness_session(&crate::secrets::ancestors(pid)));
    // A loop's script or a detached command could otherwise skip the loop rule below.
    let session = session.ok_or_else(|| {
        conflict("Run `room-cli mac switch` from the agent's own shell in a Cloudroom thread.")
    })?;
    switch_to(&m, &session, input["to"].as_str().unwrap_or_default()).await?;
    super::local_status(State(m), ConnectInfo(peer)).await
}

pub(super) async fn switch_to(m: &Arc<Manager>, session: &str, to: &str) -> Result<()> {
    // David, 2026-12-17.
    if m.unattended_loop(session) {
        return Err(conflict(
            "An unattended loop run stays on its loop's computer. The user can change it in the loop's settings.",
        ));
    }
    let device = find(m, to).await?;
    let before = m.previews.remembered().map(|p| p.device.clone());
    pin(m, &device, true);
    m.mac.touch();
    if before.as_deref() != Some(&device) {
        let name = m.mac.name_of(&device).unwrap_or_else(|| short(&device));
        let text = json!({"text": format!("Switched to {name}")});
        let _ = m.note(session, "computer_switched", text);
    }
    Ok(())
}

/// The online computer `to` names, ignoring case: its exact name or short ID, else a unique part of its name or OS.
/// Helpers open their streams within a minute of Core's start, so until then it keeps looking.
async fn find(m: &Arc<Manager>, to: &str) -> Result<String> {
    let to = to.trim().to_lowercase();
    let until = *m.mac.since.lock().unwrap() + super::ATTACH;
    loop {
        let online = probe_online(m, m.mac.online_devices()).await;
        let low = |text: &Option<String>| text.as_deref().unwrap_or_default().to_lowercase();
        let exact =
            |(id, name, _): &&Candidate| !to.is_empty() && (low(name) == to || short(id) == to);
        let part = |(_, name, os): &&Candidate| low(name).contains(&to) || low(os).contains(&to);
        let mut found: Vec<_> = online.iter().filter(exact).collect();
        if found.is_empty() && !to.is_empty() {
            found = online.iter().filter(part).collect();
        }
        if let [(device, ..)] = found[..] {
            return Ok(device.clone());
        }
        if found.len() > 1 || to.is_empty() || std::time::Instant::now() >= until {
            let why = format!(
                "No single online computer matches \"{to}\", so nothing changed. Online: {}. Run room-cli mac switch with one of their names or IDs.",
                json!(cards(&online))
            );
            return Err(Failure(StatusCode::CONFLICT, why));
        }
        // Not on `changed`: each probe's answer sets it, so that would probe every computer non-stop.
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// What `room-cli` says while a card in the chat waits on the user for a command here, instead of waiting silently.
pub(super) async fn card(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
) -> Result<Json<Value>> {
    super::local_auth(&m, peer)?;
    let session = (peer.1).and_then(|pid| m.harness_session(&crate::secrets::ancestors(pid)));
    let pick = &m.mac.pick;
    let line = session.as_ref().and_then(|session| waiting(pick, session));
    let unlock = session.and_then(|session| {
        (pick.ask_pending.lock().unwrap().values())
            .any(|p| p.sent.is_none() && p.kind == "access_unlock_request" && p.session == session)
            .then_some(
                "Waiting for the user to unlock full access for this thread on a card in the chat.",
            )
    });
    let running = m.mac.progress(peer.1);
    Ok(Json(
        json!({"line": line, "unlock": unlock, "running": running}),
    ))
}

pub(super) fn waiting(pick: &Picks, session: &str) -> Option<&'static str> {
    let picks =
        (pick.pending.lock().unwrap().values()).any(|p| p.sent.is_none() && p.session == session);
    let asks = (pick.ask_pending.lock().unwrap().values())
        .any(|p| p.sent.is_none() && p.mac && p.session == session);
    if picks {
        return Some(
            "Waiting for the user to pick which computer runs this, on a card in the chat. If they already named one, run `room-cli mac switch NAME` and this continues there.",
        );
    }
    asks.then_some("Waiting for the user to allow access to their computer, on a card in the chat.")
}

async fn ask_card(
    m: &Manager,
    session: &str,
    record_kind: &'static str,
    prefix: &str,
    mut open: Value,
    denied_msg: &'static str,
    timeout_msg: &'static str,
) -> Option<Result<()>> {
    let pick = &m.mac.pick;
    let generation = pick.ask_gen.load(Ordering::Acquire);
    let _guard = pick.ask_lock.lock().await;
    // Another command in the same burst already answered the card while we waited.
    if pick.ask_gen.load(Ordering::Acquire) != generation {
        return Some(if pick.ask_granted.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(conflict(denied_msg))
        });
    }
    let id = format!(
        "{prefix}-{}-{}",
        m.mac.run,
        pick.next.fetch_add(1, Ordering::Relaxed)
    );
    let (reply, answer) = oneshot::channel();
    let (sent, seen) = oneshot::channel();
    pick.ask_pending.lock().unwrap().insert(
        id.clone(),
        AskPending {
            session: session.to_owned(),
            mac: !open["write"].is_null(),
            kind: record_kind,
            reply,
            sent: Some(sent),
        },
    );
    let _open = AskOpen {
        m,
        session: session.to_owned(),
        id: id.clone(),
        kind: record_kind,
    };
    open["id"] = json!(id);
    open["state"] = json!("open");
    if m.note(session, record_kind, open).is_err()
        || tokio::time::timeout(UNSEEN, seen).await.is_err()
    {
        return None;
    }
    match tokio::time::timeout(ANSWER, answer).await {
        Ok(Ok(true)) => {
            pick.ask_granted.store(true, Ordering::Release);
            pick.ask_gen.fetch_add(1, Ordering::AcqRel);
            Some(Ok(()))
        }
        Ok(Ok(false)) => {
            pick.ask_granted.store(false, Ordering::Release);
            pick.ask_gen.fetch_add(1, Ordering::AcqRel);
            Some(Err(conflict(denied_msg)))
        }
        _ => Some(Err(conflict(timeout_msg))),
    }
}

/// Asks the user in chat to unlock full Cloud thread access for this restricted Default-environment loop thread.
/// Returns None on unattended loop runs or when no connected client renders the unlock card.
pub(crate) async fn ask_access_unlock(
    m: &Manager,
    session: &str,
    action: &str,
    detail: Option<&str>,
) -> Option<Result<()>> {
    if !m.interactive_human_turn(session)
        || !m
            .mac
            .pick
            .unlock_streams
            .lock()
            .unwrap()
            .contains_key(session)
    {
        return None;
    }
    let detail: Option<String> = detail
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.chars().take(160).collect());
    ask_card(
        m,
        session,
        "access_unlock_request",
        "unlock",
        json!({"action": action, "detail": detail}),
        NOT_GIVEN,
        "The user didn't answer the full-access unlock request in time. Continue without it or ask them.",
    )
    .await
}

/// After a Cloud loop's `NO_MAC` refusal on an interactive turn, asks the user in chat to unlock full access
/// (updated Desktop/PWA clients) or grant thread-only Mac access (older Desktop clients). Returns None on
/// unattended loop runs or when no client can show either card.
pub(super) async fn ask_mac_access(
    m: &Arc<Manager>,
    peer: Peer,
    run: &super::Run,
) -> Option<Result<()>> {
    let pick = &m.mac.pick;
    let session = peer
        .1
        .and_then(|pid| m.harness_session(&crate::secrets::ancestors(pid)))
        .filter(|s| m.interactive_human_turn(s))?;
    let (kind, command) = summary(run);
    if pick.unlock_streams.lock().unwrap().contains_key(&session) {
        return ask_card(
            m,
            &session,
            "access_unlock_request",
            "unlock",
            json!({"action": "access this computer", "detail": command, "kind": kind, "write": run.write}),
            NOT_GIVEN,
            "The user didn't answer the full-access unlock request in time. Continue without it or ask them.",
        )
        .await;
    }
    if !pick.ask_streams.lock().unwrap().contains_key(&session) {
        return None;
    }
    ask_card(
        m,
        &session,
        "mac_access_request",
        "mac",
        json!({"kind": kind, "command": command, "write": run.write}),
        NOT_GIVEN,
        "The user didn't answer the Mac access request in time. Continue without it or ask them.",
    )
    .await
}

pub(super) fn routes() -> Router<Arc<Manager>> {
    Router::new()
        .route("/v1/sessions/{id}/computer/{request}", post(answer))
        .route(
            "/v1/sessions/{id}/mac-access/{request}",
            post(answer_mac_access),
        )
        .route(
            "/v1/sessions/{id}/access-unlock/{request}",
            post(answer_mac_access),
        )
}

/// The app's answer to the thread Mac-access card. Only apps reach this route (Core token required).
async fn answer_mac_access(
    State(m): State<Arc<Manager>>,
    RoutePath((session, id)): RoutePath<(String, String)>,
    Json(input): Json<MacAccessAnswer>,
) -> std::result::Result<impl IntoResponse, Failure> {
    let mut pending = m.mac.pick.ask_pending.lock().unwrap();
    if !pending.get(&id).is_some_and(|p| p.session == session) {
        return Err(Failure(
            StatusCode::NOT_FOUND,
            "Unknown or expired Mac access request".into(),
        ));
    }
    let _ = pending.remove(&id).unwrap().reply.send(input.allowed);
    Ok((StatusCode::ACCEPTED, Json(json!({"accepted":true}))))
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
