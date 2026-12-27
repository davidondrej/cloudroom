//! Observe Claude's native login without reading, copying or renewing credentials ourselves.
use super::{Kind, claude};
use crate::{
    config::Config,
    observability::{Observability, Signal, now_ms},
};
use serde::Serialize;
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    sync::{Mutex as AsyncMutex, watch},
    task::JoinHandle,
};

const CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);
const SUMMARY_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
/// How long a start waits for the login check, and how long the check itself may take.
const WAIT: Duration = Duration::from_secs(10);
const CHECK_SECONDS: u64 = 30;

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Credentials {
    #[default]
    Unknown,
    Present,
    Missing,
    CheckFailed,
}

#[derive(Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum RequestStatus {
    #[default]
    Unknown,
    Accepted,
    Rejected,
}

#[derive(Default)]
struct State {
    credentials: Credentials,
    request: RequestStatus,
    request_at_ms: Option<u64>,
    recorded: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Probe {
    credentials: Credentials,
    reason: &'static str,
}

pub(crate) struct ClaudeAuth {
    state: Mutex<State>,
    /// When the last check finished, its answer, and the login generation it ran under.
    check: AsyncMutex<Option<(Instant, Probe, u64)>>,
    /// Bumped by a login change, so an answer from before it is never shared.
    logins: AtomicU64,
    stop: watch::Sender<bool>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl Default for ClaudeAuth {
    fn default() -> Self {
        Self {
            state: Mutex::new(State::default()),
            check: AsyncMutex::new(None),
            logins: AtomicU64::new(0),
            stop: watch::channel(false).0,
            worker: Mutex::new(None),
        }
    }
}

impl ClaudeAuth {
    pub fn start(self: &Arc<Self>, config: &Config, diagnostics: &Observability) {
        let mut worker = self.worker.lock().unwrap();
        if worker.is_some() || *self.stop.borrow() || !config.harnesses.contains_key(&Kind::Claude)
        {
            return;
        }
        let (this, config, diagnostics) = (self.clone(), config.clone(), diagnostics.clone());
        let mut stop = self.stop.subscribe();
        *worker = Some(tokio::spawn(async move {
            let mut tick = tokio::time::interval(CHECK_INTERVAL);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    biased;
                    _ = stop.changed() => break,
                    _ = tick.tick() => { let _ = this.ready(&config, &diagnostics).await; }
                }
            }
        }));
    }

    /// Logged in or out, or the reason word the check failed with. A check slower than a start waits keeps going in
    /// its own task, so the start's retry gets its answer: on a busy VPS, Claude's CLI can take longer than the wait,
    /// and each retry killed the check the next one needed (#3293).
    pub async fn ready(
        self: &Arc<Self>,
        config: &Config,
        diagnostics: &Observability,
    ) -> Result<bool, &'static str> {
        let started = Instant::now();
        let (this, config, diagnostics) = (self.clone(), config.clone(), diagnostics.clone());
        let check = tokio::spawn(async move { this.check(&config, &diagnostics, started).await });
        match tokio::time::timeout(WAIT, check).await {
            Ok(result) => result.unwrap_or(Err("check_failed")),
            Err(_) => Err("check_timeout"),
        }
    }

    async fn check(
        &self,
        config: &Config,
        diagnostics: &Observability,
        started: Instant,
    ) -> Result<bool, &'static str> {
        let mut check = self.check.lock().await;
        // Concurrent starts share the check they waited for, not a stale readiness cache, and only under the same
        // login (#3293).
        let probe = if let Some((at, probe, logins)) = *check
            && logins == self.logins.load(Ordering::SeqCst)
            && at >= started
        {
            probe
        } else {
            let logins = self.logins.load(Ordering::SeqCst);
            let mut stop = self.stop.subscribe();
            if *stop.borrow() {
                return Err("monitor_stopped");
            }
            let result = tokio::select! {
                biased;
                _ = stop.changed() => return Err("monitor_stopped"),
                result = claude::auth_ready(config, CHECK_SECONDS) => result,
            };
            let probe = match result {
                Ok(true) => Probe {
                    credentials: Credentials::Present,
                    reason: "credentials_present",
                },
                Ok(false) => Probe {
                    credentials: Credentials::Missing,
                    reason: "credentials_missing",
                },
                Err(reason) => Probe {
                    credentials: Credentials::CheckFailed,
                    reason,
                },
            };
            let changed = check.is_none_or(|(_, previous, _)| previous != probe);
            *check = Some((Instant::now(), probe, logins));
            let mut state = self.state.lock().unwrap();
            state.credentials = probe.credentials;
            Self::record(&mut state, diagnostics, changed, probe.reason);
            probe
        };
        match probe.credentials {
            Credentials::Present => Ok(true),
            Credentials::Missing => Ok(false),
            _ => Err(probe.reason),
        }
    }

    /// A login was switched or rejected: a check from before it is no longer shared.
    pub fn forget(&self) {
        self.logins.fetch_add(1, Ordering::SeqCst);
    }

    pub fn request(&self, accepted: bool, diagnostics: &Observability) {
        if !accepted {
            self.forget();
        }
        let mut state = self.state.lock().unwrap();
        let request = if accepted {
            RequestStatus::Accepted
        } else {
            RequestStatus::Rejected
        };
        let changed = state.request != request;
        state.request = request;
        state.request_at_ms = Some(now_ms());
        Self::record(
            &mut state,
            diagnostics,
            changed,
            if accepted {
                "inference_succeeded"
            } else {
                "authentication_failed"
            },
        );
    }

    fn record(state: &mut State, diagnostics: &Observability, changed: bool, reason: &'static str) {
        if changed
            || state
                .recorded
                .is_none_or(|at| at.elapsed() >= SUMMARY_INTERVAL)
        {
            diagnostics.record(Signal::AuthHealth {
                harness: Kind::Claude,
                credentials: state.credentials,
                last_request: state.request,
                last_request_at_ms: state.request_at_ms,
                reason: if !changed && state.recorded.is_some() {
                    "daily_summary"
                } else {
                    reason
                },
            });
            state.recorded = Some(Instant::now());
        }
    }

    pub async fn shutdown(&self) {
        self.stop.send_replace(true);
        let worker = self.worker.lock().unwrap().take();
        if let Some(worker) = worker {
            let _ = worker.await;
        }
    }
}
