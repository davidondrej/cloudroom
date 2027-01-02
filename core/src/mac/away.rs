//! A computer that is asleep or offline gets three tries. Then Cloudroom waits for it: the agent ends its turn, the
//! sandbox sleeps, and the website continues the thread once the computer is back (ADR 20261217-233500).
use super::{ATTACH, Failure, Result};
use crate::{preview::Peer, session::Manager};
use axum::http::StatusCode;
use serde_json::json;
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::{
    sync::{Notify, watch},
    time::timeout_at,
};

/// Marks a refusal because the computer is away. Any other, like Mac access turned off, reaches the agent as it is.
pub(super) const AWAY: StatusCode = StatusCode::SERVICE_UNAVAILABLE;
const TRIES: u32 = 3;
/// How often a waiting command has the website tell the user's computers to look for this sandbox.
pub(super) const ASK: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
const LATER: &str = "Continue cloud work and try again later.";
const GAVE_UP: &str = "Cloudroom already waited for it several times in a row and this thread never reached it, so it won't wait again. Tell the user what is left to do.";

/// A command its computer hasn't taken by now shows as waiting in the chat. Most are taken within a second.
pub(super) const SLOW: Duration = Duration::from_secs(3);

/// Each session's failed tries in a row, and when the last one ended.
pub(super) type Tries = Mutex<HashMap<String, (u32, Instant)>>;

/// `AWAY` when `Mac::why_unavailable`'s reason means asleep or offline. A Mac whose lid just closed still looks online
/// (`not_connected`) until its app's last report is old.
pub(super) fn code(reason: &str) -> StatusCode {
    match reason {
        "stale" | "paired_away" | "not_connected" | "never_connected" | "disconnected" => AWAY,
        _ => StatusCode::CONFLICT,
    }
}

/// Has the chat say that a command waits for its computer (busy, asleep or reconnecting), until the computer takes it or
/// the command ends: a `command_waiting` record each way. Never returns.
pub(super) async fn show_wait<T>(m: &Manager, peer: Peer, taken: &Notify) -> T {
    struct Shown<'a>(&'a Manager, String);
    impl Shown<'_> {
        fn tell(&self, waiting: bool) {
            let _ = (self.0).note(&self.1, "command_waiting", json!({"waiting": waiting}));
        }
    }
    impl Drop for Shown<'_> {
        fn drop(&mut self) {
            self.tell(false);
        }
    }
    let session = (peer.1).and_then(|pid| m.harness_session(&crate::secrets::ancestors(pid)));
    if let Some(session) = session {
        let slow = async {
            tokio::time::sleep(SLOW).await;
            // A card in the chat that asks the user says so itself.
            while m.mac.pick.has_pending(&session) {
                tokio::time::sleep(SLOW).await;
            }
        };
        let late = tokio::select! {
            () = taken.notified() => false,
            () = slow => true,
        };
        if late {
            let shown = Shown(m, session);
            shown.tell(true);
            taken.notified().await;
        }
    }
    std::future::pending().await
}

/// `attempts`, while the website tells the user's computers to look for this sandbox: now and every `ASK` of one try, as
/// long as the computer this needs isn't connected. So one lost message never costs a command its whole try.
pub(super) async fn settle<T, F: Future<Output = Result<T>>>(
    m: &Manager,
    peer: Peer,
    started: Instant,
    attempt: impl FnMut() -> F,
) -> Result<T> {
    let asking = async {
        while started.elapsed() < ATTACH {
            if let Some(api) = &m.history.api
                && m.mac.line(super::pick::chosen(m).as_deref()).is_none()
            {
                let _ = api.post("mac", &json!({"ask": true})).await;
            }
            tokio::time::sleep(ASK).await;
        }
        std::future::pending().await
    };
    tokio::select! {
        done = attempts(m, peer, started, attempt) => done,
        never = asking => never,
    }
}

/// Runs a computer command or check that began at `started`, again if its computer connects within the try. While the
/// computer is away, tells the agent what to do next.
async fn attempts<T, F: Future<Output = Result<T>>>(
    m: &Manager,
    peer: Peer,
    started: Instant,
    mut attempt: impl FnMut() -> F,
) -> Result<T> {
    let session = (peer.1).and_then(|pid| m.harness_session(&crate::secrets::ancestors(pid)));
    let mut changed = m.mac.changed.subscribe();
    loop {
        match (attempt().await, &session) {
            (Err(Failure(AWAY, why)), _) => {
                if let Some(next) = next(m, session.as_deref(), started, &mut changed).await {
                    return Err(Failure(StatusCode::CONFLICT, format!("{why} {next}")));
                }
            }
            (Ok(done), Some(session)) => {
                m.mac.tries.lock().unwrap().remove(session);
                m.computer_reached(session);
                return Ok(done);
            }
            (other, _) => return other,
        }
    }
}

/// What the agent does next, or None to run the command again: its computer connected.
async fn next(
    m: &Manager,
    session: Option<&str>,
    started: Instant,
    changed: &mut watch::Receiver<u64>,
) -> Option<String> {
    let (Some(session), Some((device, name)), true) =
        (session, m.previews.awaitable(), m.history.api.is_some())
    else {
        // An awake computer hears `settle`'s ask within seconds; one that is away shouldn't hold the agent up. Twice `ASK`, so a
        // second call or a slow answer still counts. A VPS never asks.
        let connected = m.history.api.is_some()
            && timeout_at((started + ASK * 2).into(), changed.changed())
                .await
                .is_ok();
        return (!connected).then(|| LATER.into());
    };
    let waiting = format!(
        "Cloudroom now waits for {name} at no cost, and continues this thread by itself once it is back. Don't try again. Finish what doesn't need it, tell the user in one line that you continue then, and end your turn. In a loop run, don't file the report or archive the thread yet. If the user writes first, that ends the wait: run this again if you still need it."
    );
    // A try lasts as long as a new sandbox waits for its computer, so three cover a Mac that is just waking up.
    let end = started + ATTACH;
    while !m.waits_for_computer(session)
        && Instant::now() < end
        && timeout_at(end.into(), changed.changed()).await.is_ok()
    {
        if m.mac.online(&device) {
            // A second to finish connecting, so one that connects but takes no commands is never asked in a loop.
            tokio::time::sleep(Duration::from_secs(1)).await;
            return None;
        }
    }
    // Also when a command sent side by side just began the wait.
    if m.waits_for_computer(session) {
        return Some(waiting);
    }
    let tries = {
        let mut tries = m.mac.tries.lock().unwrap();
        let (count, ended) = tries.entry(session.to_owned()).or_insert((0, started));
        // Commands sent side by side are one try.
        if started >= *ended {
            (*count, *ended) = (*count + 1, Instant::now());
        }
        *count
    };
    // A card nobody answered was already up that long: don't show it two more times.
    if tries < TRIES && started.elapsed() < super::pick::ANSWER {
        let again = format!("That was try {tries} of {TRIES}. If you need it, run this again now.");
        return Some(again);
    }
    m.mac.tries.lock().unwrap().remove(session);
    let waits = m.wait_for_computer(session, &device, &name);
    Some(if waits { waiting } else { GAVE_UP.into() })
}
