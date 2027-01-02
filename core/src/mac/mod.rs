//! Two-way Mac ↔ VM access (ADR 0113). VM agents reach the paired Mac through its helper; the Mac runs commands on the VM.
use crate::{
    observability::{Signal, elapsed_ms},
    preview::{Peer, Previews},
    session::Manager,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{ConnectInfo, DefaultBodyLimit, Path as RoutePath, Query, State},
    http::StatusCode,
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    convert::Infallible,
    fs,
    hash::{BuildHasher, RandomState},
    io,
    os::unix::{fs::FileTypeExt, fs::PermissionsExt, net::UnixStream as StdUnixStream},
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    sync::{Notify, mpsc, watch},
};
use tokio_stream::wrappers::ReceiverStream;

mod away;
pub(crate) mod pick;
mod transfer;
pub(crate) use pick::Stream as PickStream;

pub(crate) const SOCKET: &str = "/run/cloudroom/mac.sock";
/// Raw bytes per stdin, stdout, or stderr. Hex doubles this on the wire.
const LIMIT: usize = 16 * 1024 * 1024;
const BODY: usize = 5 * LIMIT;
/// A connected helper must confirm each job quickly; a sleeping Mac must not hang agents.
const ACK: Duration = Duration::from_secs(10);
/// A confirmed command this long without a result says so once on stderr, and is checked with its helper that often:
/// one that no longer holds it will never send its result (#382). One that doesn't answer keeps waiting, as before.
const CHECK: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 20 });
/// Older helpers get a job's stdin inside the job event, before they can confirm it, so big inputs (`push`) get extra
/// time at this many hex bytes per second, a slow link's speed (feedback #386). Newer helpers download it after (#576).
const SLOW_LINK: usize = 32 * 1024;
const KEEP: Duration = Duration::from_secs(3600);
/// The helper polls for newly-awake sandboxes every 60 s (`AWAKE` in `helper/net.rs` and `preview/client.py`),
/// plus pairing, so early calls on a fresh sandbox wait long enough for one full poll cycle to land.
const FRESH: Duration = Duration::from_secs(90);
const ATTACH: Duration = Duration::from_secs(75);
const MOVE_GRACE: Duration = Duration::from_secs(60);
/// A helper pairs with each awake sandbox once a minute, on its 10 s check (PAIR_SECONDS and POLL_SECONDS in
/// client.py, PAIR and POLL in helper/mod.rs), so a longer silence means its Mac sleeps or is gone.
const CHECK_IN: Duration = Duration::from_secs(90);
const UNAVAILABLE: &str =
    "Mac unavailable: the paired Mac is offline, asleep, or has Mac access turned off.";
/// The helper is connected, but `missed` in time: a command (`mac run`), or the last command or check (`mac status`).
fn not_responding(os: Option<&str>, missed: &str) -> String {
    let (title, noun) = titled(os);
    format!(
        "{title} not responding: the paired {noun} is connected but {missed} in time. It may be asleep, very busy, or on a slow connection."
    )
}
/// What texts call a computer running `os`: Windows and Linux computers aren't Macs (#4371), as in "Computer access".
fn noun(os: Option<&str>) -> &'static str {
    if matches!(os, Some("windows" | "linux")) {
        "computer"
    } else {
        "Mac"
    }
}
/// `noun` at the start of a text, and in it.
fn titled(os: Option<&str>) -> (&'static str, &'static str) {
    match noun(os) {
        "Mac" => ("Mac", "Mac"),
        noun => ("Computer", noun),
    }
}
/// The Mac's helper process restarted while running this command, so its result never arrives (#569).
const LOST: &str = "The Mac app restarted while this command was running, so its output is lost. It may have finished: check its effects before running it again.";
/// The helper no longer holds a command it confirmed, and its result never came (`Mac::check`, #382).
fn gone(os: Option<&str>) -> String {
    format!(
        "The {} no longer runs this command, but its result never reached this sandbox, so its output is lost. It may have run, fully or in part: check its effects before running it again.",
        noun(os)
    )
}
/// Core keeps jobs in memory, so a Core restart (update, crash, sandbox wake) forgets them (#1952).
const RESTARTED: &str = "Cloudroom restarted in this sandbox after this command started, so its result is lost. It may have run, fully or in part: check its effects before running it again.";
/// The helper connection changed while this command waited for it to confirm the command.
const RECONNECTED: &str = "Mac unavailable: the connection to the Mac restarted while this command was starting. Run it again.";
/// How long room-cli waits for a read Core answers from what it knows (`status`): under Codex's 10 s command
/// default, so the agent sees why instead of a killed command (#1977).
pub(crate) const QUICK: Duration = Duration::from_secs(8);
/// The same for a read that may ask the website, whose calls end within 30 s (history.rs).
pub(crate) const READ: Duration = Duration::from_secs(45);
/// How long room-cli waits for a command that may open a 5-minute interactive full-access unlock card.
pub(crate) const UNLOCK_WAIT: Duration = Duration::from_secs(330);
/// The Mac app resends its report every minute, so an older one may describe a Mac that has since slept.
const REPORTED: Duration = Duration::from_secs(150);
pub const SKILL: &str = include_str!("user-computer/SKILL.md");
/// The skill's old name, kept findable for agents and prompts that still say `cloud-mac` (#2118).
pub const SKILL_STUB: &str = "---\nname: cloud-mac\ndescription: Old name of the user-computer skill. Read user-computer instead.\n---\n\nRenamed to `user-computer`: the user's computer can be macOS, Linux, or Windows. Read the `user-computer` skill.\n";
pub const ROOM_CLI_SKILL: &str = include_str!("room-cli/SKILL.md");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Run {
    command: String,
    #[serde(default)]
    stdin: String,
    cwd: Option<String>,
    /// The command changes the Mac. Below Full access the helper refuses it or asks the user first (ADR 0186).
    #[serde(default)]
    write: bool,
    /// A `push`: the helper builds its own unpack from this and ignores `command` (#222).
    #[serde(default)]
    copy: Option<Copy>,
    /// A `mac computer-use` call (macOS, Linux, and Windows).
    #[serde(default)]
    computer_use: bool,
    /// `mac computer-use status` or `setup --browser` (distinguished for computer-pick labels).
    #[serde(default)]
    browser_setup: bool,
    /// Set once the computer takes the command (`away::show_wait`).
    #[serde(skip)]
    taken: Notify,
    /// The room-cli process that asked, so its `/card` checks get its own command's progress (#382).
    #[serde(skip)]
    pid: Option<i32>,
}
/// What a `push` copies, for the Mac helper's own unpack: the item's `name`, its place as typed (`to`), and the Mac
/// temp folder holding a copy over 16 MiB (`staged`), whose SHA-256 is the job's input. The helper places only that
/// item, so a sandbox's archive can't add other files there. Older helpers run the job's `command` instead.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Copy {
    name: String,
    to: String,
    staged: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Report {
    device: String,
    state: String,
    code: Option<i32>,
    #[serde(default)]
    stdout: String,
    #[serde(default)]
    stderr: String,
    #[serde(default)]
    truncated: bool,
    /// A `part` report's position in its stream's hex text. Some sandbox proxies drop requests over about 8 MB,
    /// so the helper sends large output in parts before a final `done` report (`upload_parts`).
    offset: Option<usize>,
    /// A `pong` to a check that asked about jobs: those the helper still holds. Older helpers send none (#382).
    jobs: Option<Vec<String>>,
}
#[derive(Deserialize)]
pub struct Device {
    device: String,
    /// New each time the helper process starts. Older helpers send none (#569).
    boot: Option<String>,
    /// The helper downloads each job's stdin after confirming it, so a big push never holds up other jobs (#576).
    #[serde(default)]
    fetch: bool,
    /// The Mac's computer name, so `mac run` and `mac status` say which Mac runs commands (#608). Older helpers send none.
    name: Option<String>,
    /// The computer's system, `macos`, `linux`, or `windows`, for `mac status` (#958). Older helpers send none.
    os: Option<String>,
    /// The helper keeps an idle standby stream when unpaired, and answers `ping` / `pair` events.
    #[serde(default)]
    standby: bool,
    /// The helper tells the website when this computer is back (`tell_back`), so a thread may wait for it.
    #[serde(default)]
    back: bool,
}
/// What the user's Mac app sees of Mac access (#109). The app reaches this sandbox even when the Mac's helper can't,
/// so agents learn why the Mac is unavailable. `problem` is the short reason Settings shows, never technical detail.
#[derive(Deserialize)]
pub struct AppReport {
    access: String,
    problem: Option<String>,
    /// An older Windows app, which hid Mac access (#871); newer ones send none.
    #[serde(default)]
    unsupported: bool,
    /// That computer's helper device; older apps send none.
    #[serde(default)]
    device: Option<String>,
}

struct Job {
    device: String,
    /// The helper process that took the job; its replacement marks the job lost.
    boot: Option<String>,
    acked: bool,
    /// When the helper confirmed it, and the room-cli process still waiting for it (`progress`, #382).
    picked: Option<Instant>,
    pid: Option<i32>,
    result: Option<Value>,
    at: Instant,
    /// Hex output received in parts so far: stdout, stderr.
    parts: [Vec<u8>; 2],
    /// Raw stdin a fetching helper downloads after confirming; freed with the result.
    stdin: Bytes,
}
struct StreamConn {
    generation: u64,
    boot: Option<String>,
    fetch: bool,
    /// True when the helper understands `ping` / `pair` SSE events (`standby=true`).
    ping: bool,
    back: bool,
    /// Whether this computer holds the pairing. A standby stream gets a chosen computer's `job` events too.
    paired: bool,
    events: Events,
    /// A job or probe went unanswered: the Mac likely slept while a proxy kept its stream open.
    stale: bool,
}
struct DeviceState {
    computer: Option<String>,
    name: Option<String>,
    os: Option<String>,
    seen: Instant,
    /// When this device last answered a job or probe, kept across reconnects: a short wake's new stream is no answer (#608).
    answered: Option<Instant>,
    /// True once this device opened a paired stream since Core started (`may_move`).
    ever_paired: bool,
    /// True once this device held a stream, paired or standby, since Core started: a refused one never did (#3578).
    streamed: bool,
    /// True when this helper uses standby SSE: only an open non-stale stream counts as online (no 90 s ghost window).
    standby: bool,
    stream: Option<StreamConn>,
    /// When its current stream missed a command and was asked to reconnect. Ends with that stream or a confirmed command.
    missed: Option<Instant>,
    /// How long its last command waited to be picked up, and when, for `mac status` (#382).
    pickup: Option<(Duration, Instant)>,
    /// Each pending status ping keeps its own answer. A late reply to another ping must not overwrite it (#5682).
    pings: BTreeMap<String, Option<Probe>>,
}

pub struct Mac {
    jobs: Mutex<BTreeMap<String, Job>>,
    /// Every computer that has asked for jobs (paired or standby), with its metadata, liveness, and SSE stream.
    devices: Mutex<BTreeMap<String, DeviceState>>,
    changed: watch::Sender<u64>,
    next: AtomicU64,
    /// Random per Core run and the start of each job ID, so `mac result` can tell a job from before a restart (#1952).
    /// A process ID can repeat after a sandbox wakes.
    run: u32,
    since: Mutex<Instant>,
    /// When the paired helper last disconnected; None if it hasn't connected since Core started.
    left: Mutex<Option<Instant>>,
    /// What each of the user's computers last reported, by its helper device (None: an app from before it sent one).
    reports: Mutex<BTreeMap<Option<String>, (AppReport, Instant)>>,
    /// The last `mac run` refusal put in diagnostics. Agents retry fast, so at most one a minute per reason.
    refused: Mutex<Option<(&'static str, Instant)>>,
    /// What `kept_off` knows, so agents polling while the Mac sleeps ask the website at most once a minute (#4152).
    scope: Mutex<Scope>,
    /// An agent couldn't reach the Mac, so the Mac app's next report asks it to check now, like `room-cli cloud check`.
    check: AtomicBool,
    /// The helper device of the Mac app that last sent this sandbox a prompt: the only Mac a sleeping one's pairing
    /// moves to (#608).
    using: Mutex<Option<String>>,
    /// When a Mac with access on last asked for jobs but the pairing stayed with an away Mac, because that Mac's app
    /// isn't the one using this sandbox (no prompt from it: loops, phones, website wakes). Cleared on attach.
    kept_out: Mutex<Option<Instant>>,
    /// The device that ran the last finished command here, or that held the pairing before it moved. A finished
    /// `mac run` names its Mac only when this changes (Marko, 2026-11-03).
    last_ran: Mutex<Option<String>>,
    /// Commands an agent or terminal is waiting on the Mac for right now. They use no CPU here (an approval pop-up, a
    /// long copy), so the dashboard and the drain count them, or the sandbox sleeps under them (feedback 0024).
    waiting: AtomicUsize,
    /// When the last one ended: a big copy's next piece, or a retry, starts a moment later (`GRACE`).
    ended: Mutex<Option<Instant>>,
    /// `/v1/vm/run` commands running here (the Compute API's exec and files, `room-cli vm run`), and when one last
    /// started or ended, in Unix ms. The dashboard and the drain count them, so a sandbox never sleeps under one.
    vm_running: AtomicUsize,
    vm_last: AtomicU64,
    /// Active computer-pick cards and streams (#232).
    pub(crate) pick: pick::Picks,
    tries: away::Tries,
}
impl Default for Mac {
    fn default() -> Self {
        Self {
            jobs: Mutex::default(),
            devices: Mutex::default(),
            changed: watch::channel(0).0,
            next: AtomicU64::new(0),
            run: RandomState::new().hash_one(std::process::id()) as u32,
            since: Mutex::new(Instant::now()),
            left: Mutex::default(),
            reports: Mutex::default(),
            refused: Mutex::default(),
            scope: Mutex::default(),
            check: AtomicBool::default(),
            using: Mutex::default(),
            kept_out: Mutex::default(),
            last_ran: Mutex::default(),
            waiting: AtomicUsize::default(),
            ended: Mutex::default(),
            vm_running: AtomicUsize::default(),
            vm_last: AtomicU64::default(),
            pick: pick::Picks::default(),
            tries: away::Tries::default(),
        }
    }
}
/// Counts one `/v1/vm/run` or Compute API command as running until it returns, however it ends.
pub(crate) struct VmRun<'a>(&'a Mac);
impl<'a> VmRun<'a> {
    fn start(mac: &'a Mac) -> Self {
        mac.inc_vm_run();
        Self(mac)
    }
}
impl Drop for VmRun<'_> {
    fn drop(&mut self) {
        self.0.dec_vm_run();
    }
}
impl Mac {
    pub(crate) fn inc_vm_run(&self) {
        self.vm_running.fetch_add(1, Ordering::Relaxed);
        self.vm_last
            .store(crate::observability::now_ms(), Ordering::Relaxed);
    }
    pub(crate) fn dec_vm_run(&self) {
        self.vm_last
            .store(crate::observability::now_ms(), Ordering::Relaxed);
        self.vm_running.fetch_sub(1, Ordering::Relaxed);
    }
    /// `/v1/vm/run` commands running now.
    pub(crate) fn vm_running(&self) -> usize {
        self.vm_running.load(Ordering::Relaxed)
    }
    /// When a `/v1/vm/run` command last started or ended (Unix ms), or 0.
    pub(crate) fn vm_last(&self) -> u64 {
        self.vm_last.load(Ordering::Relaxed)
    }
    /// Commands waiting on the Mac, or 1 for `GRACE` after the last one ended.
    pub(crate) fn waiting(&self) -> usize {
        let count = self.waiting.load(Ordering::Relaxed);
        let recent = || (self.ended.lock().unwrap()).is_some_and(|at| at.elapsed() < GRACE);
        if count == 0 && recent() { 1 } else { count }
    }
    /// A new thread or a dropped helper reopens the short wait for the Mac.
    pub(crate) fn expect(&self) {
        *self.since.lock().unwrap() = Instant::now();
    }
    /// A restarted helper can't report jobs its old process was running, so end them instead of leaving them
    /// "running" for a day (#569). A plain reconnect keeps its boot and still reports its own results.
    fn end_lost(&self, device: &str, boot: Option<&str>) {
        let Some(boot) = boot else { return };
        for job in self.jobs.lock().unwrap().values_mut() {
            if job.device == device
                && job.acked
                && job.result.is_none()
                && job.boot.as_deref().is_some_and(|old| old != boot)
            {
                job.result = Some(json!({"state":"lost","message":LOST}));
                job.stdin = Bytes::new();
                job.at = Instant::now();
            }
        }
    }
    fn job_id(&self) -> String {
        format!("{}-{}", self.run, self.next.fetch_add(1, Ordering::Relaxed))
    }
    fn touch(&self) {
        self.changed.send_modify(|n| *n += 1);
    }
    /// Records a helper asking for jobs, keeping the per-device map bounded.
    pub(super) fn record_seen(
        &self,
        device: &str,
        computer: Option<String>,
        name: Option<&str>,
        os: Option<&str>,
        standby: bool,
    ) {
        let mut devices = self.devices.lock().unwrap();
        let os = os.filter(|os| matches!(*os, "macos" | "linux" | "windows"));
        let now = Instant::now();
        let entry = devices
            .entry(device.to_owned())
            .and_modify(|d| {
                if let Some(n) = name {
                    d.name = Some(n.to_owned());
                }
                if let Some(o) = os {
                    d.os = Some(o.to_owned());
                }
                d.seen = now;
                d.standby = standby;
            })
            .or_insert_with(|| DeviceState {
                computer: None,
                name: name.map(str::to_owned),
                os: os.map(str::to_owned),
                seen: now,
                answered: None,
                ever_paired: false,
                streamed: false,
                standby,
                stream: None,
                missed: None,
                pickup: None,
                pings: BTreeMap::new(),
            });
        entry.computer = computer;
        while devices.len() > 32 {
            let Some(oldest) = devices
                .iter()
                .filter(|(k, d)| *k != device && d.stream.is_none())
                .min_by_key(|(_, d)| d.seen)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            devices.remove(&oldest);
        }
    }
    /// Whether `device` has a dispatched command without a result. Commands still waiting in the picker don't count,
    /// so parallel `mac run` calls never block each other.
    fn running_on(&self, device: &str) -> bool {
        (self.jobs.lock().unwrap().values()).any(|j| j.device == device && j.result.is_none())
    }
    fn same_computer(&self, a: &str, b: &str) -> bool {
        let devices = self.devices.lock().unwrap();
        let tag = |id: &str| devices.get(id).and_then(|d| d.computer.as_ref());
        tag(a).is_some() && tag(a) == tag(b)
    }

    /// `device`'s job stream, paired or standby, or the paired one for None. Helpers run jobs from either.
    fn line(&self, device: Option<&str>) -> Option<(u64, String, Option<String>, bool, Events)> {
        self.devices.lock().unwrap().iter().find_map(|(id, d)| {
            let this = |s: &&StreamConn| device.map_or(s.paired, |want| want == id);
            d.stream.as_ref().filter(this).map(|s| {
                (
                    s.generation,
                    id.clone(),
                    s.boot.clone(),
                    s.fetch,
                    s.events.clone(),
                )
            })
        })
    }
    /// Computers that appear online with Mac access on: any non-stale stream (paired or standby), plus older helpers
    /// without standby SSE seen within `pick::ONLINE`.
    pub(super) fn online_devices(&self) -> Vec<(String, Option<String>, Option<String>)> {
        self.devices
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, d)| {
                d.stream.as_ref().is_some_and(|s| !s.stale)
                    || (!d.standby && d.seen.elapsed() < pick::ONLINE)
            })
            .map(|(id, d)| (id.clone(), d.name.clone(), d.os.clone()))
            .collect()
    }
    /// Whether `device` holds the paired job stream, even one that went quiet.
    pub(super) fn streaming(&self, device: &str) -> bool {
        self.devices
            .lock()
            .unwrap()
            .get(device)
            .is_some_and(|d| d.stream.as_ref().is_some_and(|s| s.paired))
    }
    /// Wakes an unpaired standby stream so its helper pairs and reconnects immediately instead of waiting 30 s.
    pub(super) fn wake_standby(&self, device: &str) {
        if let Some(d) = self.devices.lock().unwrap().get_mut(device)
            && d.stream.as_ref().is_some_and(|s| !s.paired)
            && let Some(s) = d.stream.take()
        {
            let _ = s
                .events
                .try_send(Ok(Event::default().event("pair").data("{}")));
        }
    }
    /// Sends a zero-side-effect probe over `device`'s open SSE stream and waits up to `timeout` for a real answer.
    /// Older helpers without standby SSE (no open stream) stay eligible while `seen` is fresh. `recheck` (`mac status`)
    /// lets a newer helper first ask the website again about a failed check it holds (#5682); older ones ignore it. Only
    /// the answer to that ping counts then.
    async fn probe(&self, device: &str, timeout: Duration, recheck: bool) -> Option<Probe> {
        let mut changed = self.changed.subscribe();
        let id = self.job_id();
        let (generation, events, ping, fetch, stale) = {
            let mut devices = self.devices.lock().unwrap();
            let d = devices.get_mut(device)?;
            match &d.stream {
                Some(s) => {
                    if recheck && s.ping {
                        d.pings.insert(id.clone(), None);
                    }
                    (s.generation, s.events.clone(), s.ping, s.fetch, s.stale)
                }
                None => {
                    return (!d.standby && d.seen.elapsed() < pick::ONLINE)
                        .then_some(Probe::Answered);
                }
            }
        };
        if !ping && !fetch {
            return (!stale).then_some(Probe::Answered);
        }
        let asked = Instant::now();
        let own = (recheck && ping).then(|| StatusPing(self, device, &id));
        let event = if ping {
            Event::default()
                .event("ping")
                .data(json!({"id": id, "recheck": recheck}).to_string())
        } else {
            Event::default()
                .event("job")
                .data(json!({"id": id, "command": "true", "write": false}).to_string())
        };
        // try_send: a full stream means the helper stopped reading, which is no answer either.
        let sent = events.try_send(Ok(event)).is_ok();
        let deadline = asked + timeout;
        loop {
            {
                let mut devices = self.devices.lock().unwrap();
                let d = devices.get_mut(device)?;
                let answered = d.answered.is_some_and(|at| at >= asked);
                if own.is_some() {
                    if let Some(reply) = d.pings.get_mut(&id)?.take() {
                        return Some(reply);
                    }
                } else if answered {
                    return Some(Probe::Answered);
                }
                let same = d
                    .stream
                    .as_ref()
                    .is_some_and(|s| s.generation == generation);
                if !sent || !same || Instant::now() >= deadline {
                    // It answered something else: still connected, so its stream stays as it is.
                    if sent && answered && same {
                        return Some(Probe::Late);
                    }
                    drop(devices);
                    self.unanswered(device, generation);
                    return None;
                }
            }
            tokio::select! {
                _ = changed.changed() => {},
                _ = tokio::time::sleep_until(deadline.into()) => {},
            }
        }
    }
    /// This exact stream, still connected, didn't confirm a command in time. A helper that still reads its stream but
    /// takes no jobs from it stays so for days, so a paired one is asked to open a fresh one: `pair` makes it pair and
    /// reconnect at once (#4371). Only a missed command does this: a slow answer to a check never moves a stream.
    fn missed(&self, device: &str, generation: u64) {
        if let Some(d) = self.devices.lock().unwrap().get_mut(device)
            && let Some(s) = d.stream.as_ref().filter(|s| s.generation == generation)
            && s.paired
            && s.ping
        {
            let _ = (s.events).try_send(Ok(Event::default().event("pair").data("{}")));
            // Only a stream that will be replaced: a mark nothing ends would keep `mac status` offline (#4371).
            d.missed = Some(Instant::now());
        }
        self.unanswered(device, generation);
    }
    /// Why `mac status` doesn't say connected though `device` answers checks: it didn't pick up the last command (#4371).
    /// Only a text: the next command is tried as ever.
    fn missed_why(&self, device: &str) -> Option<String> {
        let devices = self.devices.lock().unwrap();
        let d = devices.get(device)?;
        let at = d.missed?;
        let (title, noun) = titled(d.os.as_deref());
        Some(format!(
            "{title} not responding: the paired {noun} answers, but didn't pick up the last command {} ago. The next `room-cli mac run` tries again on a fresh connection.",
            ago(at)
        ))
    }
    /// Every `CHECK` without a result (`due`), asks the helper behind `device`'s stream `generation`, which confirmed job
    /// `id` at `picked`, whether it still holds it, and `report` ends one it doesn't (#382). Only a helper that answers
    /// `ping`, and never in more than half its stream, so jobs, stops and `pair` always find room.
    fn check(
        &self,
        device: &str,
        (generation, id, picked): (u64, &str, Instant),
        due: &mut Option<Instant>,
    ) {
        let now = Instant::now();
        if now < *due.get_or_insert(picked + CHECK) {
            return;
        }
        *due = Some(now + CHECK);
        let devices = self.devices.lock().unwrap();
        if let Some(s) = (devices.get(device).and_then(|d| d.stream.as_ref())).filter(|s| {
            s.generation == generation
                && s.ping
                && s.events.capacity() > s.events.max_capacity() / 2
        }) {
            let ping = json!({"id": id, "jobs": [id]}).to_string();
            let _ = (s.events).try_send(Ok(Event::default().event("ping").data(ping)));
        }
    }
    /// What room-cli process `pid` says once about its command that has had no result for `CHECK` (#382): when the
    /// computer picked it up, or that it hasn't yet, with its job ID. Only that: it may still wait for approval there.
    pub(super) fn progress(&self, pid: Option<i32>) -> Option<String> {
        let (id, device, picked, at) = {
            let jobs = self.jobs.lock().unwrap();
            let (id, job) =
                (jobs.iter()).find(|(_, j)| pid.is_some() && j.pid == pid && j.result.is_none())?;
            (id.clone(), job.device.clone(), job.picked, job.at)
        };
        let since = picked.unwrap_or(at);
        if since.elapsed() < CHECK {
            return None;
        }
        let (name, os) = (self.name_of(&device), self.os_of(&device));
        let computer = match name {
            Some(name) => format!("{} \"{name}\"", noun(os.as_deref())),
            None => noun(os.as_deref()).to_owned(),
        };
        let clock = clock(since);
        Some(match picked {
            Some(_) => format!(
                "The {computer} picked up this command at {clock} UTC (job {id}). Waiting for its result (it may first need the user's approval there); stopping this command asks it to stop there too."
            ),
            None => format!(
                "Sent to the {computer} at {clock} UTC (job {id}), which hasn't picked it up yet."
            ),
        })
    }
    /// `mac status`'s note when `device`'s last command waited a while to be picked up, like a busy or slow computer (#382).
    fn slow(&self, device: &str) -> Option<String> {
        let devices = self.devices.lock().unwrap();
        let d = devices.get(device)?;
        let (waited, at) = d.pickup.filter(|(waited, _)| *waited >= away::SLOW)?;
        Some(format!(
            "The last command waited {} s for the {} to pick it up, {} ago.",
            waited.as_secs(),
            noun(d.os.as_deref()),
            ago(at)
        ))
    }
    /// This exact stream left a job or probe unanswered: a paired one goes stale, a standby one is dropped.
    fn unanswered(&self, device: &str, generation: u64) {
        if let Some(d) = self.devices.lock().unwrap().get_mut(device)
            && let Some(s) = d.stream.as_mut().filter(|s| s.generation == generation)
        {
            if s.paired {
                s.stale = true;
            } else {
                d.stream = None;
            }
        }
    }
    /// Whether a hosted sandbox's pairing may move from `holder` to `next`, a Mac with access on that asks for jobs
    /// (#608). `checked_in` is when `holder` last paired since Core started: an awake helper does once a minute.
    pub(super) fn may_move(&self, holder: &str, next: &str, checked_in: Option<Instant>) -> bool {
        let using = self.using.lock().unwrap().clone();
        // The Mac whose app sends this sandbox prompts keeps it, even with Mac access off, so its previews stay there.
        if using.as_deref() == Some(holder) {
            return false;
        }
        let awake = checked_in.is_some_and(|at| at.elapsed() < CHECK_IN);
        let (stream, streamed) = {
            let devices = self.devices.lock().unwrap();
            let stream = devices.iter().find_map(|(id, d)| {
                d.stream
                    .as_ref()
                    .filter(|s| s.paired)
                    .map(|s| (id == holder, s.stale))
            });
            let streamed = devices.get(holder).is_some_and(|d| d.ever_paired);
            (stream, streamed)
        };
        match stream {
            // A stream counts while its Mac answers and checks in: a proxy can hold a sleeping Mac's stream open.
            Some((true, false)) if awake || checked_in.is_none() => return false,
            // One is due (the first minute of a new thread or after a drop), so a reconnecting Mac keeps its pairing.
            None if self.since.lock().unwrap().elapsed() < MOVE_GRACE => return false,
            _ => {}
        }
        let streaming = stream.is_some_and(|(holds, _)| holds);
        // Takes no jobs (Mac access off): awake without a stream, or seen since Core started but never on one.
        if !streaming && (awake || checked_in.is_some() && !streamed) {
            return true;
        }
        // Away (asleep, gone, an old install): only the Mac whose app uses this sandbox takes it, so a Mac that merely
        // checks in never takes the user's other sandboxes (Marko, 2026-11-03).
        if using.as_deref() == Some(next) {
            return true;
        }
        if !awake {
            *self.kept_out.lock().unwrap() = Some(Instant::now());
        }
        false
    }
    /// The pairing moved off `from`. Its stream, maybe a sleeping Mac's that a proxy holds open, takes no more jobs, and
    /// a `mac run` waits for the new Mac as after a drop.
    pub(super) fn moved(&self, from: String) {
        if let Some(d) = self.devices.lock().unwrap().get_mut(&from)
            && d.stream.as_ref().is_some_and(|s| s.paired)
        {
            d.stream = None;
            *self.left.lock().unwrap() = Some(Instant::now());
        }
        self.expect();
        *self.last_ran.lock().unwrap() = Some(from);
        self.touch();
    }
    /// The Mac app sends its helper's device with each prompt (`mac_device` capability), so Core knows which Mac uses
    /// this sandbox. If the paired stream is missing or stale, wake this Mac's standby stream to claim the pairing.
    pub(crate) fn note_using(&self, headers: &axum::http::HeaderMap, previews: &Previews) {
        let header = |name| headers.get(name).and_then(|v| v.to_str().ok());
        if let Some(device) = header("x-cloudroom-mac-device")
            .filter(|d| d.len() == 32 && d.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            // Hex, since a name can hold any character.
            let name = header("x-cloudroom-mac-name")
                .and_then(unhex)
                .and_then(|name| String::from_utf8(name).ok());
            previews.note_used(device, name.filter(|name| computer_name(name)));
            *self.using.lock().unwrap() = Some(device.to_owned());
            let healthy_paired = self
                .devices
                .lock()
                .unwrap()
                .values()
                .any(|d| d.stream.as_ref().is_some_and(|s| s.paired && !s.stale));
            if !healthy_paired {
                self.wake_standby(device);
            }
        }
    }
    /// `device`'s name if it isn't the Mac that ran the last command, so the first run after a move says where it ran.
    /// A fresh Core doesn't know the last one: a moved sandbox may now pair the user's other computer (#4425).
    fn moved_to(&self, device: &str) -> Option<String> {
        let previous = self.last_ran.lock().unwrap().replace(device.to_owned());
        (previous.as_deref() != Some(device))
            .then(|| self.name_of(device))
            .flatten()
    }
    /// The result returned to the caller, from `device` when that device finished it. Named only on the first command
    /// after the Mac changed (a discarded one before an access-grant retry doesn't count); `mac status` and errors
    /// always name it.
    fn named(&self, (mut result, device): (Value, Option<String>)) -> Json<Value> {
        if let Some(name) = device.and_then(|d| self.moved_to(&d)) {
            result["mac"] = json!(name);
        }
        Json(result)
    }
    /// Whether `device` appears online (`online_devices`).
    pub(super) fn online(&self, device: &str) -> bool {
        (self.online_devices().iter()).any(|(id, _, _)| id == device)
    }
    /// `device`'s computer name, if its helper sent one.
    pub(super) fn name_of(&self, device: &str) -> Option<String> {
        self.devices
            .lock()
            .unwrap()
            .get(device)
            .and_then(|d| d.name.clone())
    }
    /// `device`'s OS (`macos`, `linux`, or `windows`), if its helper sent one.
    pub(super) fn os_of(&self, device: &str) -> Option<String> {
        self.devices
            .lock()
            .unwrap()
            .get(device)
            .and_then(|d| d.os.clone())
    }
    fn connected(&self, generation: u64) -> bool {
        self.devices.lock().unwrap().values().any(|d| {
            d.stream
                .as_ref()
                .is_some_and(|s| s.generation == generation)
        })
    }
    /// The app runs on Windows, so no helper will ever connect: refuse at once instead of waiting (#1334).
    fn unsupported(&self) -> bool {
        (self.reports.lock().unwrap().values())
            .any(|(r, at)| r.unsupported && at.elapsed() < REPORTED)
    }
    /// The user granted Mac access in the chat: a `kept_off` answer saved or asked before it is stale.
    fn granted(&self) {
        let mut scope = self.scope.lock().unwrap();
        scope.grants += 1;
        scope.saved = None;
    }
    /// Whether a try that began at `began` began on a fresh sandbox, whose helpers may still be finding it.
    fn fresh_at(&self, began: Instant) -> bool {
        began.saturating_duration_since(*self.since.lock().unwrap()) < FRESH
    }
    /// When a try that began at `began` stops waiting for a helper: on a fresh sandbox 75 s after it began, one deadline
    /// for all of its waits (#3578), and for a computer the user just picked `at_least` from now.
    fn until(&self, began: Instant, at_least: Duration) -> Instant {
        let fresh = if self.fresh_at(began) {
            began + ATTACH
        } else {
            began
        };
        fresh.max(Instant::now() + at_least)
    }
    fn kept_out(&self) -> bool {
        (self.kept_out.lock().unwrap()).is_some_and(|at| at.elapsed() < REPORTED)
    }
    /// Why agents can't reach the Mac: the newest thing Core or the Mac app knows (#109), with a fixed reason for
    /// diagnostics. An agent asked, so the Mac app is asked to check too, unless an away Mac keeps the pairing.
    fn why_unavailable(&self, own: Option<&str>) -> (&'static str, String) {
        // A Mac checking now can't take a pairing an away Mac keeps (Marko, 2026-11-03), so it isn't asked to.
        self.check.store(!self.kept_out(), Ordering::Relaxed);
        let paired_state = self.devices.lock().unwrap().values().find_map(|d| {
            d.stream
                .as_ref()
                .filter(|s| s.paired)
                .map(|s| (s.stale, d.answered, d.os.clone()))
        });
        match paired_state {
            Some((true, answered, os)) => {
                let last = answered.map_or(String::new(), |at| {
                    format!(" It last answered {} ago.", ago(at))
                });
                let stale = not_responding(os.as_deref(), "didn't answer");
                return ("stale", format!("{stale}{last}"));
            }
            Some((false, ..)) => return ("reconnected", RECONNECTED.into()),
            None => {}
        }
        self.why_not_connected(own, true)
    }
    /// What the app on `own`, the thread's own computer, last reported: another computer's says nothing about it. With
    /// none, the newest report. `paired`: whether the pairing's own past (`left`, `kept_out`) is this computer's.
    fn why_not_connected(&self, own: Option<&str>, paired: bool) -> (&'static str, String) {
        let kept_out = paired && self.kept_out();
        let left = self.left.lock().unwrap().filter(|_| paired);
        let since = left.map_or(String::new(), |at| {
            format!(" (last connected {} ago)", ago(at))
        });
        // A report from before the Mac last dropped off can't know about the drop: a sleeping Mac sends none.
        let after = |at: &Instant| left.is_none_or(|left| *at > left);
        let reports = self.reports.lock().unwrap();
        let report = match own {
            Some(device) => reports.get(&Some(device.to_owned())),
            None => reports.values().max_by_key(|(_, at)| *at),
        };
        match report.filter(|(_, at)| at.elapsed() < REPORTED) {
            Some((AppReport { unsupported: true, .. }, _)) => ("unsupported", "Mac unavailable: the user's Cloudroom app on Windows is too old to let cloud agents use their computer. If you need it, ask them to update Cloudroom, then pick Computer access in its sidebar; otherwise continue cloud work.".into()),
            Some((report, _)) if report.access == "off" => ("access_off", "Mac unavailable: the user turned Mac access off. If you need their Mac, ask them to turn it on in Cloudroom on that computer: Settings → Machines → its row → Mac access (Computer access on Linux and Windows), or the Off chip at the bottom of the sidebar; otherwise continue cloud work.".into()),
            Some((AppReport { problem: Some(problem), .. }, at)) if after(at) => ("mac_problem", format!("Mac unavailable: the user's Mac is online, but Mac access can't connect to Cloudroom{since}. Cloudroom shows them why in Settings → Account, with a Check now link: {problem} Continue cloud work; mention it only if you need their Mac.")),
            Some((_, at)) if after(at) && kept_out => ("paired_away", format!("Mac unavailable: this sandbox is paired with another of the user's Macs, which is away (asleep or offline){since}. It moves to the Mac the user is on once they send this thread a message from Cloudroom there.")),
            Some((_, at)) if after(at) => ("not_connected", format!("Mac unavailable: the user's Mac is online with Mac access on, but it isn't connected to this sandbox{since}. Cloudroom asked the Mac to reconnect. If it stays this way, the user can restart Cloudroom on their Mac.")),
            _ => left.map_or(("never_connected", UNAVAILABLE.into()), |at| ("disconnected", format!("Mac unavailable: the paired Mac disconnected {} ago. It may be asleep, offline, or have Mac access turned off.", ago(at)))),
        }
    }
}

impl Mac {
    /// Whether the Mac whose app last sent a prompt holds the pairing (`holder_seen`) and last checked in over 90 s ago,
    /// so `may_move` keeps it there (#2641). No check-in since Core started (a restored pairing) is unknown: no label.
    fn kept_by_prompting_mac(&self, holder_seen: Option<(String, Option<Instant>)>) -> bool {
        holder_seen.is_some_and(|(holder, at)| {
            self.using.lock().unwrap().as_deref() == Some(holder.as_str())
                && at.is_some_and(|at| at.elapsed() >= CHECK_IN)
        })
    }
}

fn ago(at: Instant) -> String {
    match at.elapsed().as_secs() / 60 {
        0 => "less than a minute".into(),
        1 => "1 minute".into(),
        minutes @ ..120 => format!("{minutes} minutes"),
        minutes => format!("{} hours", minutes / 60),
    }
}

/// `at`'s time of day in UTC.
fn clock(at: Instant) -> String {
    let now = std::time::SystemTime::now().checked_sub(at.elapsed());
    let unix = now.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    let day = unix.unwrap_or_default().as_secs() % 86_400;
    format!("{:02}:{:02}:{:02}", day / 3600, day / 60 % 60, day % 60)
}

fn computer_name(name: &str) -> bool {
    !name.is_empty() && name.chars().count() <= 64 && !name.chars().any(char::is_control)
}

#[derive(Debug)]
pub struct Failure(pub(crate) StatusCode, pub(crate) String);
impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
type Result<T> = std::result::Result<T, Failure>;
/// `kept_off`'s last answer (None: allowed or unknown) and when it came, the lookup under way, and the count of chat
/// grants, which each drop the answer and any lookup's answer from before them.
#[derive(Default)]
struct Scope {
    saved: Option<(Option<&'static str>, Instant)>,
    asking: Option<watch::Receiver<bool>>,
    grants: u64,
}
impl Scope {
    fn fresh(&self) -> Option<Option<&'static str>> {
        (self.saved)
            .filter(|(_, at)| at.elapsed() < Duration::from_secs(60))
            .map(|(why, _)| why)
    }
}
fn conflict(message: &'static str) -> Failure {
    Failure(StatusCode::CONFLICT, message.into())
}

fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        text.push(DIGITS[usize::from(byte >> 4)] as char);
        text.push(DIGITS[usize::from(byte & 15)] as char);
    }
    text
}
fn unhex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}
fn validate(run: &Run) -> Result<Vec<u8>> {
    if run.command.trim().is_empty() || run.command.len() > 65536 || run.command.contains('\0') {
        return Err(conflict("command must contain 1-65536 bytes"));
    }
    if run
        .cwd
        .as_ref()
        .is_some_and(|d| d.is_empty() || d.len() > 4096 || d.contains('\0'))
    {
        return Err(conflict("invalid folder"));
    }
    if run.stdin.len() > 2 * LIMIT {
        return Err(conflict("input exceeds the 16 MiB limit"));
    }
    unhex(&run.stdin).ok_or(conflict("stdin must be hex"))
}

/// Cancels the Mac command when its waiting agent disappears, for example after Stop. Either way its room-cli no longer
/// waits for it, so `/card` stops reporting its progress (#382).
struct Cancel {
    m: Arc<Manager>,
    id: String,
    events: Events,
    armed: bool,
}
impl Drop for Cancel {
    fn drop(&mut self) {
        if let Some(job) = self.m.mac.jobs.lock().unwrap().get_mut(&self.id) {
            job.pid = None;
        }
        if self.armed {
            let data = json!({"id":self.id}).to_string();
            let _ = self
                .events
                .try_send(Ok(Event::default().event("cancel").data(data)));
        }
    }
}

/// How long a finished Mac command still counts as waiting: the gap before a big copy's next piece, retries included.
const GRACE: Duration = Duration::from_secs(5);

#[derive(Debug, PartialEq)]
enum Probe {
    Answered,
    Refused(String),
    /// The computer answered other requests, but not this ping in time.
    Late,
}

/// Remove the pending ping on completion, timeout or cancellation.
struct StatusPing<'a>(&'a Mac, &'a str, &'a str);
impl Drop for StatusPing<'_> {
    fn drop(&mut self) {
        if let Some(d) = self.0.devices.lock().unwrap().get_mut(self.1) {
            d.pings.remove(self.2);
        }
    }
}

/// Counts one command as waiting on the Mac until its `mac run` returns: done, refused, disconnected, or stopped.
struct Waiting<'a>(&'a Mac);
impl<'a> Waiting<'a> {
    fn start(mac: &'a Mac) -> Self {
        mac.waiting.fetch_add(1, Ordering::Relaxed);
        Self(mac)
    }
}
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        *self.0.ended.lock().unwrap() = Some(Instant::now());
        self.0.waiting.fetch_sub(1, Ordering::Relaxed);
    }
}

pub fn routes() -> Router<Arc<Manager>> {
    Router::new()
        .route("/v1/mac/jobs", get(stream))
        .route("/v1/mac/helper", post(app_report))
        .route(
            "/v1/mac/results/{id}",
            post(report).layer(DefaultBodyLimit::max(BODY)),
        )
        .route("/v1/mac/jobs/{id}/stdin", get(job_stdin))
        .merge(pick::routes())
        .route(
            "/v1/vm/run",
            post(vm_run).layer(DefaultBodyLimit::max(BODY)),
        )
        .route(
            "/v1/vm/run/raw",
            post(vm_run_raw).layer(DefaultBodyLimit::max(LIMIT)),
        )
}

/// The Mac app reports what it sees of Mac access, on change and every few minutes (#109).
async fn app_report(
    State(m): State<Arc<Manager>>,
    Json(input): Json<AppReport>,
) -> Result<(StatusCode, Json<Value>)> {
    if input.access.len() > 32
        || input.problem.as_ref().is_some_and(|p| p.len() > 2048)
        || input.device.as_ref().is_some_and(|d| d.len() != 32)
    {
        return Err(conflict("Invalid Mac access report"));
    }
    // An agent here couldn't reach the Mac: the app checks now, as `room-cli cloud check` does (#608). Not when off.
    let check = input.access != "off" && m.mac.check.swap(false, Ordering::Relaxed);
    let mut reports = m.mac.reports.lock().unwrap();
    reports.retain(|_, (_, at)| at.elapsed() < REPORTED);
    reports.insert(input.device.clone(), (input, Instant::now()));
    drop(reports);
    // A `mac run` waiting for the helper rechecks, so a Windows report ends its wait.
    m.mac.touch();
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"accepted":true,"check":check})),
    ))
}

/// The paired Mac's helper receives jobs here; unpaired standby helpers hold an idle stream for `ping` / `pair`.
/// The newest connection per device replaces older ones.
async fn stream(
    State(m): State<Arc<Manager>>,
    Query(input): Query<Device>,
    headers: axum::http::HeaderMap,
) -> Result<impl IntoResponse> {
    let (events, receiver) = mpsc::channel(64);
    let generation = m.mac.next.fetch_add(1, Ordering::Relaxed);
    let name = (input.name.as_deref())
        .map(str::trim)
        .filter(|name| computer_name(name));
    let device = input.device;
    // Only helpers with Mac access on ask for jobs, so this computer could run this sandbox's commands (#232).
    // Keep the account-specific picker code out of URLs. Ignore legacy hardware-based query values.
    let computer = headers
        .get("x-cloudroom-picker")
        .and_then(|tag| tag.to_str().ok())
        .filter(|tag| tag.len() == 64 && tag.bytes().all(|b| b.is_ascii_hexdigit()))
        .map(str::to_owned);
    if let Some(tag) = &computer {
        m.previews.identify_pick(&device, tag);
    }
    m.mac
        .record_seen(&device, computer, name, input.os.as_deref(), input.standby);
    let conn = |paired| StreamConn {
        generation,
        boot: input.boot.clone(),
        fetch: input.fetch,
        ping: input.standby,
        back: input.back,
        paired,
        events: events.clone(),
        stale: false,
    };
    // Attached with the registry locked, so `release_for` sees this stream or the stream sees the release (#608).
    let attached = m.previews.while_paired(&device, || {
        *m.mac.kept_out.lock().unwrap() = None;
        let mut devices = m.mac.devices.lock().unwrap();
        for (id, d) in devices.iter_mut() {
            if id != &device && d.stream.as_ref().is_some_and(|s| s.paired) {
                d.stream = None;
            }
        }
        // A fresh stream ends the mark of one that missed a command, so `mac status` says connected again (#4371).
        if let Some(d) = devices.get_mut(&device) {
            (d.ever_paired, d.streamed, d.missed) = (true, true, None);
            d.stream = Some(conn(true));
        }
    });
    if !attached {
        // A sandbox keeps its one Mac for good, so a device that left or has Mac access off would lock this Mac out
        // for hours (#608). Free its pairing; the helper pairs again right after this 403.
        let mut moved_from = None;
        let freed = m.previews.release_for(&device, |holder, checked_in| {
            moved_from = Some(holder.to_owned());
            m.mac.may_move(holder, &device, checked_in)
        });
        if let Some(from) = moved_from.filter(|_| freed) {
            m.mac.moved(from);
            return Err(Failure(
                StatusCode::FORBIDDEN,
                "This Mac is not paired with the VM".into(),
            ));
        }
        // Older helpers, or a sandbox ready for this computer to pair now, get 403 so they pair via `/device`.
        if !input.standby || m.previews.can_pair_now(&device) {
            return Err(Failure(
                StatusCode::FORBIDDEN,
                "This Mac is not paired with the VM".into(),
            ));
        }
        if let Some(d) = m.mac.devices.lock().unwrap().get_mut(&device) {
            (d.stream, d.streamed, d.missed) = (Some(conn(false)), true, None);
        }
    }
    // A restarted helper, paired or not, can't report what its old process ran.
    m.mac.end_lost(&device, input.boot.as_deref());
    m.mac.touch();
    let mac = m.clone();
    tokio::spawn(async move {
        events.closed().await;
        let mut dropped_paired = false;
        if let Some(d) = mac.mac.devices.lock().unwrap().get_mut(&device)
            && d.stream
                .as_ref()
                .is_some_and(|s| s.generation == generation)
        {
            dropped_paired = d.stream.as_ref().is_some_and(|s| s.paired);
            d.stream = None;
        }
        if dropped_paired {
            mac.mac.expect();
            *mac.mac.left.lock().unwrap() = Some(Instant::now());
        }
        mac.mac.touch();
    });
    Ok(Sse::new(ReceiverStream::new(receiver)).keep_alive(KeepAlive::default()))
}

async fn report(
    State(m): State<Arc<Manager>>,
    RoutePath(id): RoutePath<String>,
    Json(input): Json<Report>,
) -> Result<Json<Value>> {
    let pong = input.state == "pong";
    let refused = if pong && !input.stderr.is_empty() && input.stderr.len() <= 8000 {
        unhex(&input.stderr).and_then(|why| String::from_utf8(why).ok())
    } else {
        None
    };
    // Any answer, even one too late for its job, shows the Mac is awake. Save the reason before waking status.
    if let Some(d) = m.mac.devices.lock().unwrap().get_mut(&input.device)
        && let Some(s) = d.stream.as_mut()
    {
        if pong && let Some(reply) = d.pings.get_mut(&id) {
            *reply = Some(match refused {
                Some(why) => Probe::Refused(why.chars().take(1000).collect()),
                None => Probe::Answered,
            });
        }
        s.stale = false;
        d.answered = Some(Instant::now());
        m.mac.touch();
    }
    if pong {
        // A check on a confirmed command (`Mac::check`): a helper that no longer holds it will never send its result.
        if input.jobs.is_some_and(|held| !held.contains(&id)) {
            let os = m.mac.os_of(&input.device);
            let mut jobs = m.mac.jobs.lock().unwrap();
            if let Some(job) = (jobs.get_mut(&id))
                .filter(|j| j.device == input.device && j.acked && j.result.is_none())
            {
                job.result = Some(json!({"state":"lost","message":gone(os.as_deref())}));
                (job.stdin, job.at) = (Bytes::new(), Instant::now());
                drop(jobs);
                m.mac.touch();
            }
        }
        return Ok(Json(json!({"accepted":true})));
    }
    let mut jobs = m.mac.jobs.lock().unwrap();
    let job = jobs
        .get_mut(&id)
        .filter(|j| j.device == input.device)
        .ok_or(Failure(
            StatusCode::NOT_FOUND,
            "Unknown or expired Mac job".into(),
        ))?;
    let output = [input.stdout, input.stderr];
    if output.iter().any(|hex| unhex(hex).is_none()) {
        return Err(conflict("Invalid Mac job report"));
    }
    let taken = !job.acked;
    // How long it waited to be picked up: `job.at` is still when it was sent.
    let waited = taken.then(|| job.at.elapsed());
    match (input.state.as_str(), input.offset) {
        ("running", None) => job.acked = true,
        ("part", Some(offset)) => {
            for (parts, hex) in job.parts.iter_mut().zip(&output) {
                if !hex.is_empty() {
                    crate::api::append_part(parts, offset, hex.as_bytes(), 2 * LIMIT)
                        .map_err(conflict)?;
                }
            }
            job.acked = true;
            job.at = Instant::now();
        }
        ("done", None) => {
            let [stdout, stderr] = std::mem::take(&mut job.parts);
            let [stdout, stderr] =
                [(stdout, &output[0]), (stderr, &output[1])].map(|(mut parts, rest)| {
                    parts.extend_from_slice(rest.as_bytes());
                    String::from_utf8(parts).unwrap_or_default()
                });
            if stdout.len() > 2 * LIMIT || stderr.len() > 2 * LIMIT {
                return Err(conflict("Invalid Mac job report"));
            }
            job.acked = true;
            job.at = Instant::now();
            job.stdin = Bytes::new();
            job.result = Some(json!({"state":"done","code":input.code,"stdout":stdout,
                "stderr":stderr,"truncated":input.truncated}));
        }
        _ => return Err(conflict("Invalid Mac job report")),
    }
    if taken {
        job.picked = Some(Instant::now());
    }
    drop(jobs);
    // It took a command from its stream: `mac status` no longer says it didn't, and says if it was slow (#382).
    if let Some(waited) = waited
        && let Some(d) = m.mac.devices.lock().unwrap().get_mut(&input.device)
    {
        (d.missed, d.pickup) = (None, Some((waited, Instant::now())));
    }
    m.mac.touch();
    Ok(Json(json!({"accepted":true})))
}

/// A fetching helper downloads a confirmed job's raw stdin here.
async fn job_stdin(
    State(m): State<Arc<Manager>>,
    RoutePath(id): RoutePath<String>,
    Query(input): Query<Device>,
) -> Result<Bytes> {
    let jobs = m.mac.jobs.lock().unwrap();
    jobs.get(&id)
        .filter(|j| j.device == input.device && j.acked && j.result.is_none())
        .map(|j| j.stdin.clone())
        .ok_or(Failure(
            StatusCode::NOT_FOUND,
            "Unknown or expired Mac job".into(),
        ))
}

fn local_auth(m: &Manager, peer: Peer) -> Result<()> {
    match m.previews.agent() {
        Some((_, uid)) if peer.0 == Some(uid) => Ok(()),
        _ => Err(Failure(
            StatusCode::FORBIDDEN,
            "Only the VM agent account may use Mac access".into(),
        )),
    }
}

/// Records why a `mac run` got no Mac, so a lost link can be traced after the sandbox is gone.
fn record_refusal(m: &Manager, reason: &'static str, started: Instant) {
    {
        let mut last = m.mac.refused.lock().unwrap();
        if last
            .as_ref()
            .is_some_and(|(r, at)| *r == reason && at.elapsed() < Duration::from_secs(60))
        {
            return;
        }
        *last = Some((reason, Instant::now()));
    }
    m.observability.record(Signal::MacUnavailable {
        reason,
        waited_ms: elapsed_ms(started),
        holder: m.previews.holder(),
    });
}
/// The helper's own refusal when this sandbox's settings keep it off the Mac, like a Cloud loop with Mac access off. Asked
/// when the Mac is out of reach or before a pick that can't lead to an access grant. None without an answer.
async fn kept_off(m: &Arc<Manager>) -> Option<&'static str> {
    let mut asked = {
        let mut scope = m.mac.scope.lock().unwrap();
        if let Some(why) = scope.fresh() {
            return why;
        }
        match &scope.asking {
            Some(asking) => asking.clone(),
            None => {
                m.history.api.as_ref()?;
                let (done, asking) = watch::channel(false);
                scope.asking = Some(asking.clone());
                // Its own task, so callers at the same time, or after one gave up, share one call that always saves.
                let (m, grants) = (m.clone(), scope.grants);
                tokio::spawn(async move {
                    let body = json!({});
                    let ask = m.history.api.as_ref().unwrap().post("mac", &body);
                    // A failed call, a timeout or an older website (404) counts as unknown for the minute: as before.
                    let answer = tokio::time::timeout(Duration::from_secs(5), ask).await;
                    let why = (answer.ok().and_then(std::result::Result::ok))
                        .and_then(|a| crate::helper::jobs::refusal(&a));
                    let mut scope = m.mac.scope.lock().unwrap();
                    scope.asking = None;
                    // A chat grant while it asked makes the answer stale.
                    if scope.grants == grants {
                        scope.saved = Some((why, Instant::now()));
                    }
                    let _ = done.send(true);
                });
                asking
            }
        }
    };
    let _ = asked.wait_for(|done| *done).await;
    m.mac.scope.lock().unwrap().fresh().flatten()
}
/// `kept_off`'s refusal if this sandbox's settings keep it off the Mac, else `otherwise`'s.
pub(super) async fn kept_off_or(
    m: &Arc<Manager>,
    started: Instant,
    otherwise: impl FnOnce() -> Failure,
) -> Failure {
    match kept_off(m).await {
        Some(why) => {
            record_refusal(m, "kept_off", started);
            conflict(why)
        }
        None => otherwise(),
    }
}
/// Why no computer answers, as the agent reads it. A chosen computer away gets its own reason, never the paired one's.
fn unreachable(m: &Manager) -> (&'static str, Failure) {
    let (paired, chosen) = (m.previews.paired_device(), pick::chosen(m));
    if let Some(device) = chosen.as_ref().filter(|d| paired.as_ref() != Some(*d)) {
        return ("chosen_away", pick::unavailable(m, device));
    }
    let own = chosen.or_else(|| Some(m.previews.awaitable()?.0));
    let own = own.as_deref();
    let (reason, message) = m.mac.why_unavailable(own);
    (reason, Failure(away::code(reason), naming(m, message)))
}
fn refused(m: &Manager, started: Instant) -> Failure {
    let (reason, refusal) = unreachable(m);
    // For analysis only, never shown: a heuristic that can also fire during a slow reconnect or a single Mac's stalled
    // helper (#2641). Not `paired_away`, which means another Mac was turned away.
    let kept = reason == "not_connected" && m.mac.kept_by_prompting_mac(m.previews.holder_seen());
    record_refusal(m, if kept { "holder_silent" } else { reason }, started);
    refusal
}
/// The computer that runs this sandbox's commands: the chosen one, else the paired one.
fn current(m: &Manager) -> Option<String> {
    pick::chosen(m).or_else(|| m.previews.paired_device())
}
/// Names the Mac that runs this sandbox's commands, so agents and users see when the pairing moves (#608).
fn naming(m: &Manager, message: String) -> String {
    let Some(device) = current(m) else {
        return message;
    };
    match pick::name(m, &device) {
        Some(name) => {
            let noun = noun(m.mac.os_of(&device).as_deref());
            format!("{message} This sandbox uses the {noun} \"{name}\".")
        }
        None => message,
    }
}
type Events = mpsc::Sender<std::result::Result<Event, Infallible>>;
/// The connected helper of the chosen computer, else the paired one: generation, device, boot, fetch, and its job
/// stream. Waits until `wait` (`Mac::until`) for it to connect; otherwise None at once.
async fn attach(m: &Manager, wait: Instant) -> Option<(u64, String, Option<String>, bool, Events)> {
    let mac = &m.mac;
    let mut changed = mac.changed.subscribe();
    loop {
        if let Some(line) = mac.line(pick::chosen(m).as_deref()) {
            return Some(line);
        }
        if Instant::now() >= wait || mac.unsupported() {
            return None;
        }
        tokio::select! {
            _ = changed.changed() => {},
            _ = tokio::time::sleep_until(wait.into()) => {},
        }
    }
}
fn is_loop_no_mac(result: &Value) -> bool {
    result["state"] == "done"
        && result["code"] == 126
        && result["stdout"].as_str().is_some_and(str::is_empty)
        && result["stderr"]
            .as_str()
            .and_then(unhex)
            .is_some_and(|bytes| {
                let text = String::from_utf8_lossy(&bytes);
                text.starts_with("Mac access is turned off for this Cloud loop.")
                    || text.starts_with(
                        "This sandbox has only the API keys picked for its Cloud loop,",
                    )
            })
}

async fn dispatch_job(
    m: &Arc<Manager>,
    run: &Run,
    stdin: &[u8],
    started: Instant,
    until: Instant,
) -> Result<(Value, Option<String>)> {
    let mac = &m.mac;
    let mut changed = mac.changed.subscribe();
    let Some((generation, device, boot, fetch, events)) = attach(m, until).await else {
        return Err(kept_off_or(m, started, || refused(m, started)).await);
    };
    let os = mac.os_of(&device);
    let id = mac.job_id();
    {
        let mut jobs = mac.jobs.lock().unwrap();
        jobs.retain(|_, j| j.at.elapsed() < if j.result.is_some() { KEEP } else { 24 * KEEP });
        jobs.insert(
            id.clone(),
            Job {
                device: device.clone(),
                boot,
                acked: false,
                picked: None,
                pid: run.pid,
                result: None,
                at: Instant::now(),
                parts: Default::default(),
                stdin: if fetch {
                    Bytes::copy_from_slice(stdin)
                } else {
                    Bytes::new()
                },
            },
        );
    }
    let mut data = json!({"id":id,"command":run.command,"cwd":run.cwd,"write":run.write});
    if let Some(copy) = &run.copy {
        data["copy"] = json!(copy);
    }
    if fetch {
        data["stdin_bytes"] = json!(run.stdin.len() / 2);
    } else {
        data["stdin"] = json!(run.stdin);
    }
    let data = data.to_string();
    // A helper that stopped reading fills its stream: past the pickup window the job is never sent, so it never runs,
    // and it ends below as unanswered instead of waiting for the dead connection to drop (#382).
    let job = Ok(Event::default().event("job").data(data));
    // From here on, so its room-cli's progress mark ends on every path (`Cancel`).
    let mut cancel = Cancel {
        m: m.clone(),
        id: id.clone(),
        events,
        armed: false,
    };
    let sent = cancel.events.send_timeout(job, ACK).await;
    if let Err(mpsc::error::SendTimeoutError::Closed(_)) = sent {
        mac.jobs.lock().unwrap().remove(&id);
        return Err(refused(m, started));
    }
    cancel.armed = true;
    let mut due = None;
    let slow = if fetch {
        0
    } else {
        run.stdin.len() / SLOW_LINK
    };
    let deadline = if sent.is_ok() {
        Instant::now() + ACK + Duration::from_secs(slow as u64)
    } else {
        Instant::now()
    };
    loop {
        let connected = mac.connected(generation);
        let mut picked = None;
        let gave_up = {
            let mut jobs = mac.jobs.lock().unwrap();
            let job = jobs.get(&id).ok_or_else(|| refused(m, started))?;
            if job.acked {
                run.taken.notify_one();
            }
            if let Some(result) = &job.result {
                cancel.armed = false;
                let mut result = result.clone();
                result["job"] = json!(id);
                // The device that finished it, for the one notice after the Mac changed (`Mac::named`).
                return Ok((result, Some(job.device.clone())));
            }
            if !job.acked && (!connected || Instant::now() >= deadline) {
                if connected {
                    mac.missed(&job.device, generation);
                } else {
                    mac.unanswered(&job.device, generation);
                }
                jobs.remove(&id);
                Some(connected)
            } else if !connected {
                // In-flight work keeps running on the Mac; its helper reports the result after reconnecting.
                cancel.armed = false;
                return Ok((
                    json!({"job":id,"state":"unknown","mac":mac.name_of(&job.device),
                    "message":format!("The Mac disconnected while this command was running. It may still finish; check later with: room-cli mac result {id}")}),
                    None,
                ));
            } else {
                picked = job.picked;
                None
            }
        };
        // The job is gone, so it never runs. A sleeping Mac can leave its stream open: its loop's settings still count.
        if let Some(connected) = gave_up {
            return Err(kept_off_or(m, started, || {
                if !connected {
                    return refused(m, started);
                }
                mac.check.store(true, Ordering::Relaxed);
                record_refusal(m, "not_responding", started);
                let missed = not_responding(os.as_deref(), "did not pick up this command");
                Failure(away::AWAY, naming(m, missed))
            })
            .await);
        }
        if let Some(picked) = picked {
            mac.check(&device, (generation, &id, picked), &mut due);
        }
        tokio::select! {
            _ = changed.changed() => {},
            _ = tokio::time::sleep(Duration::from_secs(1)) => {},
        }
    }
}

async fn local_run(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(mut run): Json<Run>,
) -> Result<Json<Value>> {
    local_auth(&m, peer)?;
    let stdin = validate(&run)?;
    run.pid = peer.1;
    let started = Instant::now();
    let mac = &m.mac;
    // Counted from before the wait for the Mac, under the drain's lock: a drain that begins later sees it, and a sandbox
    // going to sleep starts none (feedback 0024).
    let Some(_waiting) = m.unless_draining(|| Waiting::start(mac)) else {
        return Err(conflict(
            "This sandbox is going to sleep, so the command did not run. Try again.",
        ));
    };
    let attempt = || run_on_mac(&m, peer, &run, &stdin, started);
    tokio::select! {
        done = away::settle(&m, peer, started, attempt) => done,
        never = away::show_wait(&m, peer, &run.taken) => never,
    }
}

async fn run_on_mac(
    m: &Arc<Manager>,
    peer: Peer,
    run: &Run,
    stdin: &[u8],
    started: Instant,
) -> Result<Json<Value>> {
    let mac = &m.mac;
    // Two or more computers could run it: the user picks one in the chat (#232).
    let began = Instant::now();
    let picked = pick::choose(m, peer, run, began).await?.unwrap_or_default();
    let result = dispatch_job(m, run, stdin, started, mac.until(began, picked)).await?;
    if !is_loop_no_mac(&result.0) {
        return Ok(mac.named(result));
    }
    let denied_at = Instant::now();
    let Some(asked) = pick::ask_mac_access(m, peer, run).await else {
        return Err(conflict(crate::helper::jobs::KEPT_OFF));
    };
    asked?;
    mac.granted();
    let soon = || mac.until(Instant::now(), Duration::ZERO);
    let retry = dispatch_job(m, run, stdin, Instant::now(), soon()).await?;
    // If approved from another Mac or phone within the paired helper's 2 s NO_MAC cooldown, wait it out once.
    if is_loop_no_mac(&retry.0)
        && let Some(wait) = Duration::from_millis(2200).checked_sub(denied_at.elapsed())
    {
        tokio::time::sleep(wait).await;
        let last = dispatch_job(m, run, stdin, Instant::now(), soon()).await?;
        return Ok(mac.named(last));
    }
    Ok(mac.named(retry))
}

async fn local_result(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<Value>> {
    local_auth(&m, peer)?;
    let jobs = m.mac.jobs.lock().unwrap();
    let Some(job) = jobs.get(&id) else {
        // Only confirmed jobs reach the agent, so one from an earlier Core run may have run (#1952).
        if id
            .split_once('-')
            .is_some_and(|(run, _)| run != m.mac.run.to_string())
        {
            return Ok(Json(json!({"job":id,"state":"lost","message":RESTARTED})));
        }
        return Err(Failure(
            StatusCode::NOT_FOUND,
            "Unknown or expired Mac job".into(),
        ));
    };
    let mut result = job.result.clone().unwrap_or(json!({"state":"running"}));
    result["job"] = json!(id);
    Ok(Json(result))
}

/// The caller has its result: free it now. Big copies confirm each piece, so they never pile up in memory.
async fn local_forget(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    RoutePath(id): RoutePath<String>,
) -> Result<Json<Value>> {
    local_auth(&m, peer)?;
    let mut jobs = m.mac.jobs.lock().unwrap();
    if jobs.get(&id).is_some_and(|job| job.result.is_some()) {
        jobs.remove(&id);
    }
    Ok(Json(json!({"forgotten":true})))
}

/// The same check as `mac run` (#608): wait for the helper as it does, then probe it for a real answer, so a
/// stream left open by a sleeping Mac isn't "connected".
async fn local_status(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
) -> Result<Json<Value>> {
    local_auth(&m, peer)?;
    let (mac, started) = (&m.mac, Instant::now());
    let name = Mutex::new(None);
    let check = || async {
        let away = match pick::kept(&m, peer).await {
            Err(away) => away,
            Ok(wait) => {
                let device = attach(&m, mac.until(Instant::now(), wait)).await;
                let device = device.map(|(_, device, ..)| device);
                let answer = match &device {
                    Some(device) => mac.probe(device, ACK, true).await,
                    None => None,
                };
                *name.lock().unwrap() = current(&m).and_then(|d| pick::name(&m, &d));
                if let Some(reply) = answer {
                    // An answer to a check, after a command it didn't pick up (#4371) or refused at its check with the
                    // website (#5682), or answers only to other things in time (#5682): say so, and don't wait.
                    let why = device.and_then(|d| mac.missed_why(&d).or_else(|| {
                        let title = titled(mac.os_of(&d).as_deref()).0;
                        match reply {
                            Probe::Answered => None,
                            Probe::Refused(why) => Some(format!("{title} connected, but it refused the last command: {why}")),
                            Probe::Late => Some(format!("{title} connected, but it didn't answer this check in time. Try `room-cli mac status` again.")),
                        }
                    }));
                    return match why {
                        Some(why) => Err(Failure(StatusCode::CONFLICT, naming(&m, why))),
                        None => Ok(()),
                    };
                }
                unreachable(&m).1
            }
        };
        Err(kept_off(&m).await.map_or(away, conflict))
    };
    let checked = away::settle(&m, peer, started, check).await;
    let name = name.into_inner().unwrap();
    let mut status = match checked {
        Ok(()) => json!({"connected":true,"mac":name}),
        Err(Failure(_, reason)) => json!({"connected":false,"reason":reason,"mac":name}),
    };
    // Windows runs commands in Git Bash with all four access levels.
    let current = current(&m);
    if let Some(os) = current.as_ref().and_then(|d| mac.os_of(d)) {
        status["os"] = json!(os);
    }
    if let Some(slow) = current.as_ref().and_then(|d| mac.slow(d)) {
        status["slow"] = json!(slow);
    }
    if let Some(computers) = pick::others(&m, current.as_deref()) {
        status["computers"] = json!(computers);
    }
    Ok(Json(status))
}

/// Every route on the agent socket. Two modules using the same method and path panic here, which a test catches.
fn agent_router() -> Router<Arc<Manager>> {
    Router::new()
        .route("/jobs", post(local_run))
        .route("/jobs/{id}", get(local_result).delete(local_forget))
        .route("/status", get(local_status))
        .route("/switch", post(pick::switch))
        .route("/card", get(pick::card))
        .merge(crate::secrets::agent_routes())
        .merge(crate::session::thread::agent_routes())
        .merge(crate::session::report::agent_routes())
        .merge(crate::session::snippets::agent_routes())
        .merge(crate::session::director::agent_routes())
        .merge(crate::session::automation::agent_routes())
        .merge(crate::computer_use::agent_routes())
        .merge(crate::gpu::agent_routes())
        .merge(crate::sandbox::agent_routes())
        .merge(crate::hosting::agent_routes())
        .merge(crate::decide::agent_routes())
        .merge(crate::connectors::agent_routes())
        .layer(DefaultBodyLimit::max(BODY))
}

pub async fn listen(manager: &Arc<Manager>) -> io::Result<()> {
    let Some((path, _)) = manager.previews.agent() else {
        return Ok(());
    };
    if let Ok(info) = fs::symlink_metadata(&path) {
        if !info.file_type().is_socket() || StdUnixStream::connect(&path).is_ok() {
            return Err(io::Error::other("Mac access socket is already occupied"));
        }
        fs::remove_file(&path)?;
    }
    let listener = UnixListener::bind(&path)?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o666))?;
    let app = agent_router().with_state(manager.clone());
    tokio::spawn(async move {
        if axum::serve(listener, app.into_make_service_with_connect_info::<Peer>())
            .await
            .is_err()
        {
            eprintln!("Cloudroom Mac access socket stopped");
        }
    });
    Ok(())
}

/// Keeps output even when a background process holds the pipe open after the command exits.
async fn capped(mut reader: impl AsyncRead + Unpin, kept: Arc<Mutex<(Vec<u8>, bool)>>) {
    let mut buffer = vec![0; 65536];
    while let Ok(n) = reader.read(&mut buffer).await {
        if n == 0 {
            break;
        }
        let mut kept = kept.lock().unwrap();
        let room = LIMIT - kept.0.len();
        kept.1 |= n > room;
        kept.0.extend_from_slice(&buffer[..n.min(room)]);
    }
}

/// `?keep=true`: the command outlives its request, for up to 15 minutes (#1970). A proxy that drops a long request
/// (Cloudflare's 524 after 100 s) then loses only the answer: the app's GitHub clone goes on, and the app checks back.
/// Older Cores ignore the query and end the command with its request, as before.
#[derive(Deserialize)]
struct Keep {
    #[serde(default)]
    keep: bool,
}
const KEPT: Duration = Duration::from_secs(15 * 60);
const LATE: &str = "VM command did not finish in 15 minutes";

/// The paired Mac runs a shell command as the VM agent account.
async fn vm_run(
    State(m): State<Arc<Manager>>,
    Query(keep): Query<Keep>,
    Json(run): Json<Run>,
) -> Result<Json<Value>> {
    let stdin = validate(&run)?;
    if !keep.keep {
        return execute(&m, run, stdin, false).await;
    }
    // Its own task, which a dropped request doesn't cancel; past the limit, it ends like a dropped request did.
    let task = tokio::spawn(async move {
        let ran = tokio::time::timeout(KEPT, execute(&m, run, stdin, false)).await;
        ran.unwrap_or_else(|_| Err(Failure(StatusCode::GATEWAY_TIMEOUT, LATE.into())))
    });
    task.await
        .map_err(|error| Failure(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?
}

/// Like `vm_run`, with the command in the query and stdin as the raw body: half the bytes of hex.
/// Bulk project copies use it, so it stays blocked while disk space is critically low.
async fn vm_run_raw(
    State(m): State<Arc<Manager>>,
    Query(run): Query<Run>,
    stdin: Bytes,
) -> Result<Json<Value>> {
    validate(&run)?;
    execute(&m, run, stdin.into(), true).await
}

async fn execute(m: &Manager, run: Run, stdin: Vec<u8>, gated: bool) -> Result<Json<Value>> {
    // Counted under the drain's lock, like a Mac command: a drain that begins later waits for it, and a sandbox going
    // to sleep starts none.
    let Some(_running) = m.unless_draining(|| VmRun::start(&m.mac)) else {
        return Err(conflict(
            "This sandbox is going to sleep, so the command did not run. Try again.",
        ));
    };
    let home = &m.config.account_home;
    let folder = run.cwd.as_ref().map_or(home.clone(), |d| home.join(d));
    if !folder.is_dir() {
        return Err(conflict("VM folder not found"));
    }
    let mut command = tokio::process::Command::new("/bin/bash");
    command
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", home)
        .env("LANG", "C.UTF-8")
        .args(["-lc", &run.command])
        .current_dir(folder)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Plain commands are the emergency way in: they still run while storage is blocked.
    let spawned = if gated {
        m.storage.spawn_writer(&mut command)
    } else {
        m.storage.spawn_operator(&mut command)
    };
    let (mut child, _workload) = spawned.map_err(|error| {
        Failure(
            StatusCode::CONFLICT,
            format!("VM command could not start: {error}"),
        )
    })?;
    let mut input = child.stdin.take().unwrap();
    tokio::spawn(async move {
        let _ = input.write_all(&stdin).await;
    });
    let (out, err) = (Arc::new(Mutex::default()), Arc::new(Mutex::default()));
    let readers = [
        tokio::spawn(capped(child.stdout.take().unwrap(), out.clone())),
        tokio::spawn(capped(child.stderr.take().unwrap(), err.clone())),
    ];
    let status = child.wait().await.map_err(|error| {
        Failure(
            StatusCode::CONFLICT,
            format!("VM command status unavailable: {error}"),
        )
    })?;
    for reader in readers {
        let _ = tokio::time::timeout(Duration::from_secs(2), reader).await;
    }
    let (out, err) = (out.lock().unwrap(), err.lock().unwrap());
    Ok(Json(
        json!({"code":status.code(),"stdout":hex(&out.0),"stderr":hex(&err.0),
        "truncated":out.1 || err.1}),
    ))
}

/// Mac paths may start with ~; everything else stays literal.
fn quote(path: &str) -> String {
    let (prefix, rest) = match path {
        "~" => ("\"$HOME\"", ""),
        _ => match path.strip_prefix("~/") {
            Some(rest) => ("\"$HOME\"/", rest),
            None => ("", path),
        },
    };
    if rest.is_empty() {
        return prefix.to_owned();
    }
    format!("{prefix}{}", literal(rest))
}

/// Quotes `text` for the shell exactly as written, `~` included.
fn literal(text: &str) -> String {
    format!("'{}'", text.replace('\'', "'\\''"))
}

pub(crate) async fn request(
    socket: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> io::Result<Value> {
    let (field, limit) = match path {
        "/jobs" => ("line", None),
        "/storage" | "/hosting" => {
            // Allow a 70 s website call on either side of the unlock. Writes keep Core's own limits and retries.
            let read = matches!(
                body.as_ref().and_then(|b| b["action"].as_str()),
                Some("storage-list" | "storage-usage" | "storage-link" | "list")
            );
            (
                "unlock",
                read.then_some(UNLOCK_WAIT + Duration::from_secs(140)),
            )
        }
        _ => return request_within(socket, method, path, body, None).await,
    };
    let mut answer = std::pin::pin!(request_within(socket, method, path, body, limit));
    tokio::select! {
        result = &mut answer => result,
        () = show_card(socket, field) => answer.await,
    }
}

/// `request` that gives up after `limit`, saying which step Core stalled at, so a Core that is busy or restarting
/// never leaves room-cli silent (#1977). A Unix socket takes the connection even while Core's accept loop is stuck.
pub(crate) async fn request_within(
    socket: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
    limit: Option<Duration>,
) -> io::Result<Value> {
    let sent = AtomicBool::new(false);
    let exchange = async {
        let mut stream = UnixStream::connect(socket).await.map_err(|error| {
            io::Error::other(format!(
                "Cloudroom agent access is not installed on this VM ({socket}: {error})"
            ))
        })?;
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let head = format!(
            "{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        );
        stream.write_all(head.as_bytes()).await?;
        stream.write_all(body.as_bytes()).await?;
        sent.store(true, Ordering::Relaxed);
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await?;
        Ok::<_, io::Error>(response)
    };
    let response = match limit {
        None => exchange.await?,
        Some(limit) => tokio::time::timeout(limit, exchange).await.map_err(|_| {
            io::Error::new(
                io::ErrorKind::TimedOut,
                format!(
                    "Cloudroom Core did not {} this request within {} s: it is busy or restarting. Continue other work and try again in a minute.",
                    if sent.load(Ordering::Relaxed) { "answer" } else { "take" },
                    limit.as_secs_f64().round()
                ),
            )
        })??,
    };
    let split = response
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| io::Error::other("invalid Mac access response"))?;
    let head = &response[..split];
    let body = &response[split + 4..];
    let value: Value = serde_json::from_slice(body).map_err(|_| unreadable(head, body))?;
    // #210: only non-2xx replies fail the CLI; a 200 status object (like `thread output` for a
    // shared-sandbox child) may carry a top-level `error` field describing the child's last turn.
    if http_status(head).is_none_or(|code| !(200..300).contains(&code)) {
        if let Some(message) = value.get("error").and_then(Value::as_str) {
            return Err(io::Error::other(message.to_owned()));
        }
        return Err(unreadable(head, body));
    }
    Ok(value)
}

fn http_status(head: &[u8]) -> Option<u16> {
    let line = head.split(|&b| b == b'\r' || b == b'\n').next()?;
    std::str::from_utf8(line)
        .ok()?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()
}

/// #4089: names Core's status for a reply that isn't JSON. Only a complete 4xx/5xx `text/plain`
/// reply (an Axum rejection) shows its text, so a cut-off success reply never prints secrets.
fn unreadable(head: &[u8], body: &[u8]) -> io::Error {
    let head = String::from_utf8_lossy(head);
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|l| l.split_once(' '))
        .map_or("", |(_, s)| s.trim());
    let header = |name: &str| {
        lines.clone().find_map(|l| {
            let (key, value) = l.split_once(':')?;
            key.trim().eq_ignore_ascii_case(name).then(|| value.trim())
        })
    };
    let failed = matches!(status.as_bytes().first(), Some(b'4' | b'5'));
    let plain =
        header("content-type").is_some_and(|t| t.to_ascii_lowercase().starts_with("text/plain"));
    let complete = header("content-length").is_none_or(|n| n.parse() == Ok(body.len()));
    let text = String::from_utf8_lossy(body);
    let text = text.trim();
    let detail = if text.is_empty() {
        " with no message".to_owned()
    } else if failed && plain && complete {
        format!(": {}", text.chars().take(500).collect::<String>())
    } else {
        " with a reply room-cli couldn't read".to_owned()
    };
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("Cloudroom Core answered {status}{detail}"),
    )
}

pub(crate) async fn send_job(socket: &str, body: Value) -> io::Result<Value> {
    request(socket, "POST", "/jobs", Some(body)).await
}

/// A computer command's room-cli said once that its computer picked it up (`show_card`); later copy pieces don't.
static RUNNING: AtomicBool = AtomicBool::new(false);
/// How often room-cli asks Core for a card, or whether its computer command runs (`show_card`).
const CARD: Duration = Duration::from_millis(if cfg!(test) { 100 } else { 5000 });
/// Report a waiting card once on stderr. Long commands stop checking after three minutes (#4739). A computer command
/// also says once, per room-cli run, that its computer picked it up and its job ID (#382), so it keeps checking until
/// then, also after a pick card's 5 minutes; no card can follow that. Older Cores never say it.
async fn show_card(socket: &str, field: &str) {
    use std::io::Write;
    let (mut card, mut running) = (true, field == "line" && !RUNNING.load(Ordering::Relaxed));
    for asked in 0.. {
        if asked >= 36 && !running {
            break;
        }
        tokio::time::sleep(CARD).await;
        let Ok(reply) = request_within(socket, "GET", "/card", None, Some(QUICK)).await else {
            // A Core without `/card` never says it runs: 3 minutes, as for a card.
            running &= asked + 1 < 36;
            continue;
        };
        running &= reply.get("running").is_some();
        if let Some(line) = reply[field].as_str().filter(|_| card) {
            let _ = writeln!(io::stderr(), "{line}");
            card = false;
        }
        if let Some(line) = reply["running"].as_str().filter(|_| running) {
            if !RUNNING.swap(true, Ordering::Relaxed) {
                let _ = writeln!(io::stderr(), "{line}");
            }
            break;
        }
        if !card && !running {
            break;
        }
    }
}

/// Returns the finished command's stdout, or an error with its output.
fn finished(value: Value) -> io::Result<(Option<i32>, Vec<u8>, Vec<u8>)> {
    if value["state"] != "done" {
        return Err(io::Error::other(value.to_string()));
    }
    let stream = |key: &str| {
        value[key]
            .as_str()
            .and_then(unhex)
            .ok_or_else(|| io::Error::other("invalid Mac output"))
    };
    if value["truncated"] == true {
        eprintln!("Output exceeded 16 MiB and was truncated.");
    }
    Ok((
        value["code"].as_i64().map(|c| c as i32),
        stream("stdout")?,
        stream("stderr")?,
    ))
}

/// Returns the process exit code.
pub async fn cli(args: &[String]) -> io::Result<i32> {
    let mut args = args.to_vec();
    let mut socket = SOCKET.to_owned();
    if args.first().map(String::as_str) == Some("--socket") && args.len() > 1 {
        socket = args.remove(1);
        args.remove(0);
    }
    let usage = "room-cli mac run [--cwd DIR] [--stdin] [--write] COMMAND
room-cli mac pull MAC_PATH [VM_PATH]
room-cli mac push VM_PATH [MAC_PATH]
room-cli mac result JOB
room-cli mac status
room-cli mac switch NAME    the computer the user named runs this thread's commands
room-cli mac computer-use status | setup --browser | tools [TOOL] | call TOOL ['JSON'] [--purpose WHY]
Runs on the user's paired Mac as the user, in their home folder by default.
Flags go before COMMAND: room-cli mac run --cwd DIR 'COMMAND'. Later words,
flags included, go to COMMAND. DIR is relative to their home folder, or absolute.
Add --write when a command changes the Mac. Unless the user gives Full access,
other commands run read-only, and --write needs their approval.
pull and push work like cp: into an existing folder or a path ending in /,
else under that new name, which must not exist yet.";
    let name = args.first().cloned().unwrap_or_default();
    match (name.as_str(), &args[1.min(args.len())..]) {
        ("run", rest) => {
            let (mut cwd, mut stdin, mut write, mut words) = (None, false, false, Vec::new());
            let mut rest = rest.iter();
            while let Some(word) = rest.next() {
                match word.as_str() {
                    // After the command words, `--help` belongs to the command: `mac run ls --help`.
                    "--help" | "-h" if words.is_empty() => {
                        println!("{usage}");
                        return Ok(0);
                    }
                    "--cwd" if words.is_empty() => cwd = rest.next().cloned(),
                    "--stdin" if words.is_empty() => stdin = true,
                    "--write" if words.is_empty() => write = true,
                    // `--` ends the flags: everything after it is the command (#3899).
                    "--" if words.is_empty() => words.extend(rest.by_ref().cloned()),
                    _ => words.push(word.clone()),
                }
            }
            if words.is_empty() {
                return Err(io::Error::other(usage));
            }
            let mut input = Vec::new();
            if stdin {
                std::io::Read::read_to_end(&mut std::io::stdin(), &mut input)?;
            }
            let body =
                json!({"command":words.join(" "),"stdin":hex(&input),"cwd":cwd,"write":write});
            print_result(send_job(&socket, body).await?).await
        }
        // Before `--help`, which goes to the Mac's own `computer-use`.
        ("computer-use", rest) => computer_use(&socket, rest).await,
        (_, rest) if rest.iter().any(|w| matches!(w.as_str(), "--help" | "-h")) => {
            println!("{usage}");
            Ok(0)
        }
        ("result", [job]) if job.bytes().all(|b| b.is_ascii_digit() || b == b'-') => {
            let path = format!("/jobs/{job}");
            let value = request_within(&socket, "GET", &path, None, Some(QUICK)).await?;
            let stdout = value["stdout"].as_str().and_then(unhex);
            if stdout.is_some_and(|stdout| transfer::archive(&stdout)) {
                return Err(io::Error::other(format!(
                    "Mac job {job} was part of a room-cli mac pull. Its output is copy data only that pull could use, so it isn't printed. Nothing was copied to the VM: run the pull again."
                )));
            }
            print_result(value).await
        }
        ("status", []) => {
            println!("{}", request(&socket, "GET", "/status", None).await?);
            Ok(0)
        }
        ("switch", words) if !words.is_empty() => {
            let body = json!({"to": words.join(" ")});
            println!("{}", request(&socket, "POST", "/switch", Some(body)).await?);
            Ok(0)
        }
        ("pull", [source, rest @ ..]) if rest.len() <= 1 => {
            transfer::pull(&socket, source, rest.first().map_or(".", String::as_str)).await
        }
        ("push", [source, rest @ ..]) if rest.len() <= 1 => {
            let to = rest.first().map_or("~", String::as_str);
            transfer::stoppable(&socket, None, transfer::push(&socket, source, to)).await
        }
        _ => {
            println!("{usage}");
            Ok(if matches!(name.as_str(), "" | "--help" | "-h") {
                0
            } else {
                2
            })
        }
    }
}

/// The Cloudroom app's CLI on the user's computer: its `~/.local/bin` link, else the macOS app's copy, else PATH's.
const APP_CLI: &str = "c=\"$HOME/.local/bin/room-cli\"; [ -x \"$c\" ] || \
     c=/Applications/Cloudroom.app/Contents/Resources/app.asar.unpacked/node_modules/room-runtime/host-daemon/dist/room-cli; \
     [ -x \"$c\" ] || \
     c=/Applications/Cloudroom.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/host-daemon/dist/room-cli; \
     [ -x \"$c\" ] || c=room-cli;";
/// Where `mac computer-use` saves the screenshots its replies carry.
const SHOTS: &str = "/tmp/cloudroom-mac-computer-use";

/// `room-cli mac computer-use ARGS`: the app's Computer Use on the user's computer, as this thread, so its sidebar row
/// shows it and the user approves computer use once per thread (docs/scopes/computer-use.md). This sandbox's own screen
/// stays `room-cli computer-use`. Every call counts as a change: Read-only refuses it, Ask first asks.
async fn computer_use(socket: &str, args: &[String]) -> io::Result<i32> {
    print_result(computer_use_job(socket, args, std::env::var("ROOM_THREAD_ID")).await?).await
}

/// The finished job `computer_use` prints, with the app's reply made ready for this sandbox.
async fn computer_use_job(
    socket: &str,
    args: &[String],
    thread: std::result::Result<String, std::env::VarError>,
) -> io::Result<Value> {
    // A shared child has no app thread, so only its browser setup card goes without one: the helper's exported, verified
    // owning thread names it (#3183). Every other call needs its own thread, so a child never uses its parent's approval.
    let thread = match thread {
        Err(std::env::VarError::NotPresent) if args == ["setup", "--browser"] => String::new(),
        Ok(thread)
            if !thread.is_empty()
                && thread
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') =>
        {
            format!("ROOM_THREAD_ID={thread} ")
        }
        _ => {
            return Err(io::Error::other(
                "Run this from a Cloudroom thread (ROOM_THREAD_ID is not set).",
            ));
        }
    };
    let mut random = [0; 8];
    io::Read::read_exact(&mut fs::File::open("/dev/urandom")?, &mut random)?;
    let id = hex(&random);
    // The reply follows its own line: a login shell's startup text can come first (#1012).
    let mark = format!("cloudroom-computer-use-{id}");
    let words: Vec<String> = args.iter().map(|word| literal(word)).collect();
    let command = format!(
        "{APP_CLI} echo {mark}; {thread}\"$c\" computer-use {}",
        words.join(" ")
    );
    let browser_setup = matches!(args.first().map(String::as_str), Some("status"))
        || (matches!(args.first().map(String::as_str), Some("setup"))
            && args.iter().any(|word| word == "--browser"));
    let body = json!({
        "command": command,
        "stdin": "",
        "cwd": null,
        "write": true,
        "computer_use": true,
        "browser_setup": browser_setup
    });
    let mut value = send_job(socket, body).await?;
    if value["state"] == "done"
        && let Some(stdout) = value["stdout"].as_str().and_then(unhex)
    {
        let mut stdout = save_shots(&stdout, &mark, &id)?;
        // An app older than the helper's owning-thread export can't name a shared child's thread (#3183).
        if thread.is_empty()
            && serde_json::from_slice::<Value>(&stdout).is_ok_and(|v| v["error"] == "no_thread")
        {
            stdout =
                format!("{}\n", json!({"error": "no_thread", "message": NO_OWNER})).into_bytes();
        }
        // An older app without the computer-use command replies "unknown command" on stdout/stderr.
        let stderr = value["stderr"].as_str().and_then(unhex).unwrap_or_default();
        if value["code"].as_i64().is_some_and(|c| c != 0)
            && (String::from_utf8_lossy(&stdout)
                .to_ascii_lowercase()
                .contains("unknown command")
                || String::from_utf8_lossy(&stderr)
                    .to_ascii_lowercase()
                    .contains("unknown command"))
        {
            stdout = format!(
                "{}\n",
                json!({"error": "unsupported", "message": OLD_APP_CU})
            )
            .into_bytes();
        }
        // Only the user gives permissions (#5750): an agent tried to turn on App control and Chrome scripting with
        // `mac run` while its approval card waited.
        if let Ok(mut reply) = serde_json::from_slice::<Value>(&stdout)
            && matches!(
                reply["error"].as_str(),
                Some(
                    "approval_pending"
                        | "permissions_missing"
                        | "app_denied"
                        | "setup_pending"
                        | "setup_dismissed"
                )
            )
        {
            let message = reply["message"].as_str().unwrap_or_default();
            reply["message"] = format!("{message} {USER_ONLY}").trim_start().into();
            stdout = format!("{reply}\n").into_bytes();
        }
        value["stdout"] = hex(&stdout).into();
    }
    Ok(value)
}

const USER_ONLY: &str = "Only the user can allow this. Wait for them. Never approve prompts or change macOS or browser permissions yourself, with `room-cli mac run` or any other way.";
const NO_OWNER: &str = "This shared child has no thread of its own, and the Cloudroom app on the user's computer is too old to use its parent's. Ask the user to update Cloudroom on that computer, or to finish browser setup there in Settings > Plugins > Computer Use (Browser control), then retry.";
const OLD_APP_CU: &str = "The Cloudroom app on the user's computer is too old for Computer Use. Ask the user to update Cloudroom on that computer, then retry.";

/// Drops what came before `mark`, and saves the screenshots the app sends Cloud threads inline (`NAME_png_b64`) here,
/// as `NAME_file` paths like a Local thread gets: the agent can't read the user's computer's files.
fn save_shots(stdout: &[u8], mark: &str, id: &str) -> io::Result<Vec<u8>> {
    let text = String::from_utf8_lossy(stdout);
    let reply = text
        .split_once(&format!("{mark}\n"))
        .map_or(&*text, |(_, reply)| reply);
    let Ok(mut value) = serde_json::from_str::<Value>(reply) else {
        return Ok(reply.as_bytes().to_vec());
    };
    let mut count = 0;
    shots_to_files(&mut value, SHOTS, id, &mut count)?;
    if count == 0 {
        return Ok(reply.as_bytes().to_vec());
    }
    Ok(format!("{}\n", serde_json::to_string_pretty(&value)?).into_bytes())
}

/// Saves Cua's known inline screenshot fields (`screenshot_{png,jpeg,jpg}_b64`) at top-level or `observation.state`
/// to `dir` with internally generated filenames, and puts the path at `screenshot_file`. Untrusted nested payloads
/// (such as raw `browser_cdp` results) and arbitrary JSON keys are never converted or used in paths (#3799).
pub(crate) fn shots_to_files(
    value: &mut Value,
    dir: &str,
    id: &str,
    count: &mut usize,
) -> io::Result<()> {
    let safe_id: String = id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let Some(root) = value.as_object_mut() else {
        return Ok(());
    };
    save_object_shots(root, dir, &safe_id, count)?;
    if let Some(state) = root
        .get_mut("observation")
        .and_then(Value::as_object_mut)
        .and_then(|obs| obs.get_mut("state"))
        .and_then(Value::as_object_mut)
    {
        save_object_shots(state, dir, &safe_id, count)?;
    }
    Ok(())
}

fn save_object_shots(
    map: &mut serde_json::Map<String, Value>,
    dir: &str,
    safe_id: &str,
    count: &mut usize,
) -> io::Result<()> {
    const SHOT_KEYS: [(&str, bool); 3] = [
        ("screenshot_png_b64", true),
        ("screenshot_jpeg_b64", false),
        ("screenshot_jpg_b64", false),
    ];
    for (key, is_png) in SHOT_KEYS {
        if let Some(data) = map.get(key).and_then(Value::as_str) {
            *count += 1;
            let bytes = crate::fs::unbase64(data);
            // The bytes decide the extension: Cua 0.73 sends JPEG browser screenshots under `screenshot_png_b64`.
            let jpeg = bytes.starts_with(&[0xff, 0xd8, 0xff]);
            let file = format!(
                "{dir}/screenshot-{safe_id}-{count}.{}",
                if is_png && !jpeg { "png" } else { "jpg" }
            );
            fs::create_dir_all(dir)?;
            fs::write(&file, bytes)?;
            map.remove(key);
            map.insert("screenshot_file".into(), file.into());
        }
    }
    Ok(())
}

async fn print_result(value: Value) -> io::Result<i32> {
    let mac = value["mac"].as_str().map(str::to_owned);
    // #1817: cut output must not pass `&&` or `set -e` as complete. A failed command keeps its own code.
    let cut = value["truncated"] == true;
    let (code, stdout, stderr) = finished(value)?;
    use std::io::Write;
    std::io::stdout().write_all(&stdout)?;
    std::io::stdout().flush()?;
    std::io::stderr().write_all(&stderr)?;
    let gap = if stderr.is_empty() || stderr.ends_with(b"\n") {
        ""
    } else {
        "\n"
    };
    // Only after the Mac changed; stderr, so piped output and `mac pull` archives stay unchanged (#608).
    if let Some(mac) = &mac {
        let _ = writeln!(io::stderr(), "{gap}Ran on the Mac \"{mac}\".");
    }
    if cut && code == Some(0) {
        let gap = if mac.is_some() { "" } else { gap };
        eprintln!(
            "{gap}The command exited 0, but its output passed 16 MiB and was cut, so this exits 1. Do not rerun it as is: write the output to a file on the Mac and copy it with `room-cli mac pull`."
        );
        return Ok(1);
    }
    Ok(code.unwrap_or(1))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_shot_is_named_by_its_bytes_not_its_key() {
        // Cua 0.73 sends JPEG browser screenshots under `screenshot_png_b64`.
        let id = format!("test-{}", std::process::id());
        let mut value = serde_json::json!({
            "screenshot_png_b64": "/9j/4A==",
            "observation": { "state": { "screenshot_png_b64": "iVBORw==" } },
            "../../escape_png_b64": "iVBORw==",
            "result": {
                "../../escape_png_b64": "iVBORw==",
                "screenshot_png_b64": "iVBORw=="
            }
        });
        let mut count = 0;
        super::shots_to_files(&mut value, super::SHOTS, &id, &mut count).unwrap();
        assert_eq!(count, 2);
        let (jpeg, png) = (
            value["screenshot_file"].as_str().unwrap(),
            value["observation"]["state"]["screenshot_file"]
                .as_str()
                .unwrap(),
        );
        assert!(
            jpeg.starts_with(super::SHOTS) && jpeg.ends_with(".jpg"),
            "{jpeg}"
        );
        assert!(
            png.starts_with(super::SHOTS) && png.ends_with(".png"),
            "{png}"
        );
        assert_eq!(std::fs::read(jpeg).unwrap(), [0xff, 0xd8, 0xff, 0xe0]);
        assert_eq!(value["../../escape_png_b64"], "iVBORw==");
        assert_eq!(value["result"]["../../escape_png_b64"], "iVBORw==");
        assert_eq!(value["result"]["screenshot_png_b64"], "iVBORw==");
        let _ = (std::fs::remove_file(jpeg), std::fs::remove_file(png));
    }

    #[test]
    fn agent_socket_routes_do_not_collide() {
        // A duplicate method and path panics when Core opens the socket, which would stop Core in every sandbox.
        let _ = super::agent_router();
    }

    #[test]
    fn a_command_counts_as_waiting_until_its_run_returns() {
        // The dashboard and the drain read this count, so a sandbox never sleeps under a Mac approval pop-up.
        let mac = super::Mac::default();
        let (first, second) = (super::Waiting::start(&mac), super::Waiting::start(&mac));
        assert_eq!(mac.waiting(), 2);
        drop(first);
        assert_eq!(mac.waiting(), 1);
        drop(second);
        assert_eq!(
            mac.waiting(),
            1,
            "a big copy's next piece comes a moment later"
        );
        let past = std::time::Instant::now().checked_sub(super::GRACE);
        *mac.ended.lock().unwrap() = past;
        assert_eq!(mac.waiting(), 0);
    }

    #[test]
    fn the_first_command_since_core_started_names_its_computer() {
        // #4425: a moved sandbox starts a fresh Core that may pair the user's other computer, so say where it ran.
        let mac = super::Mac::default();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        mac.record_seen(&a, None, Some("PC A"), None, false);
        mac.record_seen(&b, None, Some("PC B"), None, false);
        let named = |device: Option<&String>| {
            let result = serde_json::json!({"state":"done"});
            mac.named((result, device.cloned())).0["mac"].clone()
        };
        // A disconnect's `unknown` reply carries no device, so it doesn't use up the name.
        assert!(named(None).is_null());
        assert_eq!(named(Some(&a)), "PC A");
        assert!(named(Some(&a)).is_null());
        assert_eq!(named(Some(&b)), "PC B");
    }

    #[test]
    fn a_push_job_keeps_its_copy_for_the_mac() {
        // Security fix (#222): without `copy`, the Mac helper falls back to the sandbox's own unpack command.
        let copy =
            serde_json::json!({"name":"notes.txt","to":"~/x/","staged":"/tmp/cloudroom.abc"});
        let body = serde_json::json!({"command":"true","stdin":"","write":true,"copy":copy});
        let run: super::Run = serde_json::from_value(body).unwrap();
        assert_eq!(serde_json::json!(run.copy), copy);
    }

    #[test]
    fn mac_status_says_why_from_the_app_report() {
        // #871: older Windows apps send "off" with `unsupported`, so agents ask for an update, not a hidden setting.
        for (extra, reason) in [
            ("", "access_off"),
            (r#","unsupported":true"#, "unsupported"),
        ] {
            let report = format!(r#"{{"access":"off","problem":null{extra}}}"#);
            let mac = super::Mac::default();
            let now = std::time::Instant::now();
            let reported = (serde_json::from_str(&report).unwrap(), now);
            mac.reports.lock().unwrap().insert(None, reported);
            assert_eq!(mac.why_unavailable(None).0, reason, "{report}");
            // #1334: only Windows skips the wait for the helper; an old report may predate a reinstall.
            assert_eq!(mac.unsupported(), !extra.is_empty(), "{report}");
            let old = now.checked_sub(super::REPORTED).unwrap();
            mac.reports.lock().unwrap().get_mut(&None).unwrap().1 = old;
            assert!(!mac.unsupported(), "{report}");
        }
        // #2641: diagnostics record `holder_silent` only for the prompting Mac holding the pairing with an old check-in.
        let (mac, b) = (super::Mac::default(), "b".repeat(32));
        let now = Some(std::time::Instant::now());
        let old = std::time::Instant::now().checked_sub(super::CHECK_IN);
        assert!(!mac.kept_by_prompting_mac(Some((b.clone(), old))));
        *mac.using.lock().unwrap() = Some(b.clone());
        assert!(mac.kept_by_prompting_mac(Some((b.clone(), old))));
        assert!(!mac.kept_by_prompting_mac(Some((b.clone(), now))));
        // A pairing restored after a restart has no check-in yet: unknown, so `not_connected` as before.
        assert!(!mac.kept_by_prompting_mac(Some((b.clone(), None))));
        assert!(
            !mac.kept_by_prompting_mac(Some(("a".repeat(32), old)))
                && !mac.kept_by_prompting_mac(None)
        );
    }

    fn pick_config() -> crate::config::Config {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap();
        // Tests run in parallel, sometimes in the same nanosecond.
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("cloudroom-pick-{}-{n}", nanos.as_nanos()));
        std::fs::create_dir(&dir).unwrap();
        std::fs::create_dir(dir.join("previews")).unwrap();
        use std::os::unix::fs::MetadataExt;
        let uid = std::fs::metadata(&dir).unwrap().uid();
        let setup = serde_json::json!({"socket":dir.join("p.sock"),"agent_uid":uid,"tunnel":true});
        std::fs::write(dir.join("previews/setup.json"), setup.to_string()).unwrap();
        crate::config::Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: dir.clone(),
            repository: dir.clone(),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: dir.clone(),
            default_harness: crate::runtime::Kind::Codex,
            harnesses: Default::default(),
            storage: None,
            rpc_timeout: std::time::Duration::from_secs(30),
            diagnostic_upload: std::time::Duration::from_secs(1),
            previous_exit_wait: std::time::Duration::ZERO,
        }
    }

    #[tokio::test]
    async fn one_choice_per_computer_after_probing() {
        let mut config = pick_config();
        config.instance = Some("room-test".into());
        let m = super::Manager::open(config.clone()).unwrap();
        let (a, b, c) = ("a".repeat(32), "b".repeat(32), "c".repeat(32));
        let connect = |id: &str, computer: Option<&str>| {
            let query = serde_json::from_value(serde_json::json!({
                "device": id, "name": "MacBook Pro", "os": "macos", "computer": "1".repeat(64)
            }))
            .unwrap();
            let mut headers = axum::http::HeaderMap::new();
            if let Some(tag) = computer {
                headers.insert("x-cloudroom-picker", tag.parse().unwrap());
            }
            super::stream(
                axum::extract::State(m.clone()),
                axum::extract::Query(query),
                headers,
            )
        };
        let choices = || super::pick::probe_online(&m, m.mac.online_devices());
        // Older non-standby clients count as live for 90 seconds after asking for jobs.
        let tag = "1".repeat(64);
        let pair = |id: &str| {
            m.previews.pair(
                serde_json::from_value(serde_json::json!({
                    "device": id, "public_key": format!("ssh-ed25519 {}", "A".repeat(68))
                }))
                .unwrap(),
            )
        };
        pair(&a).unwrap();
        let _active = connect(&a, Some(&tag)).await.unwrap();
        assert!(connect(&b, Some(&tag)).await.is_err());
        assert_eq!(choices().await[0].0, a);
        *m.mac.using.lock().unwrap() = Some(b.clone());
        let live = choices().await;
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].0, b);
        let run = serde_json::from_value(serde_json::json!({"command":"true"})).unwrap();
        let choose =
            || super::pick::choose(&m, super::Peer(None, None), &run, std::time::Instant::now());
        #[cfg(target_os = "linux")]
        {
            let app = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            let port = app.local_addr().unwrap().port();
            let preview = m.previews.register(port).await.unwrap();
            m.previews.report(serde_json::from_value(serde_json::json!({
                "device": a, "generation": preview["generation"], "port": port, "local_port": port
            })).unwrap()).unwrap();
            assert!(choose().await.is_err());
            assert!(m.previews.paired(&a));
            m.previews.close(port).unwrap();
        }
        assert_eq!(choose().await.unwrap(), Some(super::pick::PICKED));
        assert!(pair(&a).is_err());
        pair(&b).unwrap();
        let _ = connect(&c, Some(&"2".repeat(64))).await;
        assert_eq!(choices().await.len(), 2);
        let _ = connect(&b, None).await;
        assert_eq!(choices().await.len(), 3);
        let _ = connect(&a, Some("invalid")).await;
        let _ = connect(&c, Some("invalid")).await;
        assert_eq!(choices().await.len(), 3);
        // Core's 1 s diagnostics timer may write meanwhile.
        let _ = std::fs::remove_dir_all(config.state_dir);
    }

    #[tokio::test]
    async fn parallel_commands_still_restore_a_remembered_computer_from_an_idle_holder() {
        let config = pick_config();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let pick = serde_json::json!({"device": a, "picker": "1".repeat(64)});
        std::fs::write(
            config.state_dir.join("previews/pinned.json"),
            pick.to_string(),
        )
        .unwrap();
        let m = super::Manager::open(config.clone()).unwrap();
        let device = serde_json::json!({"device": b, "public_key": format!("ssh-ed25519 {}", "A".repeat(68))});
        m.previews
            .pair(serde_json::from_value(device).unwrap())
            .unwrap();
        m.mac
            .record_seen(&a, Some("1".repeat(64)), None, None, false);
        m.mac.record_seen(&b, None, None, None, false);
        // Two `mac run` calls in parallel both count as waiting; neither runs on `b`.
        m.mac.waiting.store(2, std::sync::atomic::Ordering::Relaxed);
        let run = serde_json::from_value(serde_json::json!({"command":"true"})).unwrap();
        let picked = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            super::pick::choose(&m, super::Peer(None, None), &run, std::time::Instant::now()),
        );
        assert!(picked.await.expect("restores without waiting").is_ok());
        assert_eq!(m.previews.pinned(), Some(a));
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    #[tokio::test]
    async fn remember_follows_the_computer_without_taking_the_prompting_apps_pairing() {
        let config = pick_config();
        let (a, b, tag) = ("a".repeat(32), "b".repeat(32), "1".repeat(64));
        {
            // Upgrade a legacy installation-only pick. An unrelated installation cannot claim it.
            std::fs::write(
                config.state_dir.join("previews/pinned.json"),
                serde_json::to_vec(&a).unwrap(),
            )
            .unwrap();
            let before = crate::preview::Previews::open(&config).unwrap();
            let pick = before.remembered().unwrap();
            before.identify_pick(&b, &"2".repeat(64));
            assert!(pick.computer().is_none());
            // Only the original installation can refresh the code after a local cache reset.
            before.identify_pick(&a, &"3".repeat(64));
            before.identify_pick(&b, &tag);
            assert_eq!(pick.computer(), Some("3".repeat(64)));
            before.identify_pick(&a, &tag);
            assert!(before.still_remembered(&pick));
        }
        let m = super::Manager::open(config.clone()).unwrap();
        let run = serde_json::from_value(serde_json::json!({"command":"true"})).unwrap();
        let choose =
            || super::pick::choose(&m, super::Peer(None, None), &run, std::time::Instant::now());
        m.mac.record_seen(&b, Some(tag.clone()), None, None, false);
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_millis(500), choose())
                .await
                .expect("the remembered computer is already online")
                .unwrap(),
            Some(super::pick::PICKED)
        );
        assert_eq!(m.previews.pinned().as_ref(), Some(&b));
        m.previews
            .pair(
                serde_json::from_value(serde_json::json!({
                    "device": b, "public_key": format!("ssh-ed25519 {}", "A".repeat(68))
                }))
                .unwrap(),
            )
            .unwrap();
        *m.mac.using.lock().unwrap() = Some(b.clone());
        m.mac.record_seen(&a, Some(tag), None, None, false);
        choose().await.unwrap();
        assert!(m.previews.paired(&b));
        // Even if that app stops taking jobs, its prompts still protect its pairing (#608).
        m.mac.devices.lock().unwrap().get_mut(&b).unwrap().standby = true;
        assert!(choose().await.is_err() && m.previews.paired(&b));
        let old = m.previews.remembered().unwrap();
        super::pick::pin(&m, &b, true);
        assert!(m.previews.restore_pick(&old, &a, |_| false).is_err());
        assert_eq!(
            crate::preview::Previews::open(&config)
                .unwrap()
                .remembered()
                .unwrap()
                .computer(),
            old.computer()
        );
        m.previews.revoke(&a).unwrap();
        assert!(m.previews.remembered().is_some());
        m.previews.revoke(&b).unwrap();
        assert!(m.previews.remembered().is_none() && m.previews.pinned().is_none());
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    #[tokio::test]
    async fn status_follows_the_loops_computer_not_the_one_that_paired_first() {
        let config = pick_config();
        let (home, other) = ("a".repeat(32), "b".repeat(32));
        let saved = serde_json::json!({"device":home,"name":"Pro"}).to_string();
        std::fs::write(config.state_dir.join("previews/pinned.json"), saved).unwrap();
        let m = super::Manager::open(config.clone()).unwrap();
        let device = serde_json::json!({"device":other,"public_key":format!("ssh-ed25519 {}", "A".repeat(68))});
        (m.previews.pair(serde_json::from_value(device).unwrap())).unwrap();
        m.mac.record_seen(&other, None, Some("Air"), None, false);
        let (events, _jobs) = tokio::sync::mpsc::channel(1);
        let answers = super::StreamConn {
            generation: 0,
            boot: None,
            fetch: false,
            ping: false,
            back: false,
            paired: true,
            events,
            stale: false,
        };
        m.mac
            .devices
            .lock()
            .unwrap()
            .get_mut(&other)
            .unwrap()
            .stream = Some(answers);
        let agent = super::Peer(m.previews.agent().map(|(_, uid)| uid), None);
        let status = super::local_status(
            axum::extract::State(m.clone()),
            axum::extract::ConnectInfo(agent),
        );
        let status = status.await.unwrap().0;
        assert_eq!(status["connected"], false);
        assert!(status["reason"].as_str().unwrap().contains("\"Pro\""));
        // Once it is back, it takes the sandbox from the other one.
        m.mac.record_seen(&home, None, None, None, false);
        let wait = super::pick::kept(&m, agent).await.unwrap();
        assert_eq!(wait, super::pick::PICKED);
        assert!(!m.previews.paired(&other));
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    #[tokio::test]
    async fn a_stream_that_stopped_reading_refuses_the_job_instead_of_hanging() {
        // #382: a helper that stopped draining its job stream filled it, and every `mac run` hung with no output.
        use super::*;
        let config = pick_config();
        let m = Manager::open(config.clone()).unwrap();
        let (a, key) = ("a".repeat(32), format!("ssh-ed25519 {}", "A".repeat(68)));
        m.previews
            .pair(serde_json::from_value(json!({"device":a,"public_key":key})).unwrap())
            .unwrap();
        m.mac
            .record_seen(&a, None, Some("PC"), Some("linux"), false);
        let (events, mut jobs) = mpsc::channel(1);
        events.try_send(Ok(Event::default().event("ping"))).unwrap();
        let stream = StreamConn {
            generation: 0,
            boot: None,
            fetch: false,
            ping: false,
            back: false,
            paired: true,
            events,
            stale: false,
        };
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(stream);
        let run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        let job = dispatch_job(
            &m,
            &run,
            &[],
            Instant::now(),
            m.mac.until(Instant::now(), Duration::ZERO),
        );
        let refused = tokio::time::timeout(Duration::from_secs(30), job)
            .await
            .expect("hung");
        let refused = refused.unwrap_err().1;
        // #4371: a Linux or Windows computer isn't a Mac.
        let missed = not_responding(Some("linux"), "did not pick up this command");
        assert!(refused.starts_with("Computer not responding: the paired computer is connected"));
        assert!(refused.contains(&missed) && refused.contains("the computer \"PC\""));
        // The job never reached the helper, so it can't run later.
        assert!(
            jobs.try_recv().is_ok()
                && jobs.try_recv().is_err()
                && m.mac.jobs.lock().unwrap().is_empty()
        );
        // #4371: a helper that reads its stream but took no command from it is asked to open a fresh one. A slow answer
        // to a check (the picker's, or `mac status`'s) only makes it stale, as before.
        let (events, mut got) = mpsc::channel(4);
        let stream = StreamConn {
            generation: 1,
            boot: None,
            fetch: true,
            ping: true,
            back: false,
            paired: true,
            events,
            stale: false,
        };
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(stream);
        m.mac.unanswered(&a, 1);
        let stale = m.mac.devices.lock().unwrap()[&a]
            .stream
            .as_ref()
            .is_some_and(|s| s.stale);
        assert!(got.try_recv().is_err() && stale);
        m.mac.missed(&a, 1);
        assert!(format!("{:?}", got.try_recv().unwrap()).contains("event: pair"));
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn status_says_a_computer_that_answers_checks_missed_the_last_command() {
        // #4371: a Windows PC answered every ping, so `mac status` said connected while every `mac run` failed.
        use super::*;
        let config = pick_config();
        let m = Manager::open(config.clone()).unwrap();
        *m.mac.since.lock().unwrap() = Instant::now() - FRESH;
        let (a, key) = ("a".repeat(32), format!("ssh-ed25519 {}", "A".repeat(68)));
        m.previews
            .pair(serde_json::from_value(json!({"device":a,"public_key":key})).unwrap())
            .unwrap();
        m.mac
            .record_seen(&a, None, Some("PC"), Some("windows"), true);
        let (events, mut got) = mpsc::channel(8);
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(StreamConn {
            generation: m.mac.next.fetch_add(1, Ordering::Relaxed),
            boot: None,
            fetch: true,
            ping: true,
            back: false,
            paired: true,
            events,
            stale: false,
        });
        // It answers every ping, but takes commands only once `takes` is set. Its pongs say why its last check with the
        // website failed, while `refusing` holds one (#5682), and `rechecks` counts the pings that may ask again. Those it
        // answers 300 ms late, after a command it picked up meanwhile, as when it asks the website first.
        let (helper, takes, pairs, refusing, rechecks) = (
            m.clone(),
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicUsize::new(0)),
            Arc::new(Mutex::new(String::new())),
            Arc::new(AtomicUsize::new(0)),
        );
        let (taking, paired, refuses, asks) = (
            takes.clone(),
            pairs.clone(),
            refusing.clone(),
            rechecks.clone(),
        );
        tokio::spawn(async move {
            while let Some(Ok(event)) = got.recv().await {
                let event = format!("{event:?}");
                let mut answers = vec![(ping_id(&event), "pong")];
                let late = event.contains(r#"\"recheck\":true"#);
                if late {
                    asks.fetch_add(1, Ordering::Relaxed);
                }
                if event.contains("event: pair") {
                    paired.fetch_add(1, Ordering::Relaxed);
                } else if event.contains("event: job") && taking.load(Ordering::Relaxed) {
                    answers.extend(
                        helper
                            .mac
                            .jobs
                            .lock()
                            .unwrap()
                            .keys()
                            .map(|id| (id.clone(), "done")),
                    );
                }
                for (id, state) in answers {
                    let why = super::hex(refuses.lock().unwrap().as_bytes());
                    let input = Json(
                        serde_json::from_value(
                            json!({"device":"a".repeat(32),"state":state,"stderr":why}),
                        )
                        .unwrap(),
                    );
                    if late && state == "pong" {
                        let other = json!({"device":"a".repeat(32),"state":"running"});
                        let other = Json(serde_json::from_value(other).unwrap());
                        let _ =
                            report(State(helper.clone()), RoutePath("other".into()), other).await;
                        let helper = helper.clone();
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(300)).await;
                            let _ = report(State(helper.clone()), RoutePath(id), input).await;
                            // An older ping's clean answer arrives before status reads its own refusal.
                            let old = json!({"device":"a".repeat(32),"state":"pong"});
                            let old = Json(serde_json::from_value(old).unwrap());
                            let _ = report(State(helper), RoutePath("old".into()), old).await;
                        });
                        continue;
                    }
                    let _ = report(State(helper.clone()), RoutePath(id), input).await;
                }
            }
        });
        assert_eq!(status(&m).await["connected"], true);
        assert!(ran(&m).await.is_err());
        // A missed command asks it to reconnect; its answered checks don't make `mac status` say connected.
        let quiet = status(&m).await;
        let reason = quiet["reason"].as_str().unwrap();
        assert_eq!(
            (&quiet["connected"], pairs.load(Ordering::Relaxed)),
            (&json!(false), 1)
        );
        assert!(reason.starts_with("Computer not responding: the paired computer answers, but didn't pick up the last command"));
        assert!(
            reason.contains("tries again on a fresh connection")
                && reason.contains("the computer \"PC\"")
        );
        // It's only a text: the next command is still sent, and once one is taken, status says connected.
        takes.store(true, Ordering::Relaxed);
        assert_eq!(ran(&m).await.unwrap(), a);
        assert_eq!(status(&m).await["connected"], true);
        // #382: a pickup that took a while shows too, so slow pickups can be seen before they become misses.
        assert!(status(&m).await["slow"].is_null());
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().pickup =
            Some((Duration::from_secs(6), Instant::now()));
        let slow = status(&m).await;
        assert_eq!(slow["connected"], true);
        assert_eq!(
            slow["slow"],
            "The last command waited 6 s for the computer to pick it up, less than a minute ago."
        );
        // #5682: it refused the last command at its check with the website, so status says so until a check passes. Its
        // check lets it ask the website again first.
        *refusing.lock().unwrap() = "Cloudroom did not confirm access in time.".into();
        let before = rechecks.load(Ordering::Relaxed);
        let refused = status(&m).await;
        assert!(rechecks.load(Ordering::Relaxed) > before);
        assert_eq!(refused["connected"], false);
        assert!(refused["reason"].as_str().unwrap().starts_with(
            "Computer connected, but it refused the last command: Cloudroom did not confirm access"
        ));
        // Its own answer came too late, after another one: connected to Core, so its stream stays usable.
        assert_eq!(
            m.mac.probe(&a, Duration::from_millis(100), true).await,
            Some(Probe::Late)
        );
        assert!(
            !m.mac.devices.lock().unwrap()[&a]
                .stream
                .as_ref()
                .unwrap()
                .stale
        );
        assert!(m.mac.devices.lock().unwrap()[&a].pings.is_empty());
        refusing.lock().unwrap().clear();
        assert_eq!(status(&m).await["connected"], true);
        // The mark ends with the stream that missed: a fresh one clears it, and a miss on an old one never sets it.
        m.mac.missed(&a, 0);
        assert!(m.mac.missed_why(&a).is_some());
        let fresh = serde_json::from_value(json!({"device":a,"standby":true})).unwrap();
        let fresh = super::stream(State(m.clone()), Query(fresh), Default::default()).await;
        m.mac.missed(&a, 0);
        assert!(fresh.is_ok() && m.mac.missed_why(&a).is_none());
        // One that can't be asked to reconnect (no `ping`) gets none: nothing would end it.
        let old = serde_json::from_value(json!({"device":a})).unwrap();
        let old = super::stream(State(m.clone()), Query(old), Default::default()).await;
        let at = (m.mac.devices.lock().unwrap().get(&a))
            .and_then(|d| Some(d.stream.as_ref()?.generation));
        m.mac.missed(&a, at.unwrap());
        assert!(old.is_ok() && m.mac.missed_why(&a).is_none());
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    #[tokio::test]
    async fn a_confirmed_command_says_it_runs_and_ends_once_its_helper_no_longer_holds_it() {
        // #382: a helper confirmed a command, then never reported it, and `mac run` waited silently for good.
        use super::*;
        let config = pick_config();
        let m = Manager::open(config.clone()).unwrap();
        let (a, key) = ("a".repeat(32), format!("ssh-ed25519 {}", "A".repeat(68)));
        m.previews
            .pair(serde_json::from_value(json!({"device":a,"public_key":key})).unwrap())
            .unwrap();
        m.mac
            .record_seen(&a, None, Some("PC"), Some("windows"), true);
        // It confirms each job. It holds the first through one check, then drops it. It never answers the second one's
        // checks.
        let (events, mut got) = mpsc::channel(8);
        let stream = |generation, events| StreamConn {
            generation,
            boot: None,
            fetch: true,
            ping: true,
            back: false,
            paired: true,
            events,
            stale: false,
        };
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(stream(0, events));
        let (helper, seen) = (m.clone(), Arc::new(Mutex::new(Vec::new())));
        let log = seen.clone();
        tokio::spawn(async move {
            let (mut jobs, mut checks) = (0, 0);
            while let Some(Ok(event)) = got.recv().await {
                let event = format!("{event:?}");
                log.lock().unwrap().push(event.clone());
                let id = (helper.mac.jobs.lock().unwrap().iter())
                    .find(|(_, j)| j.result.is_none())
                    .map(|(id, _)| id.clone())
                    .unwrap_or_default();
                let (state, held) = if event.contains("event: job") {
                    jobs += 1;
                    ("running", None)
                } else if event.contains("event: ping") && jobs == 1 {
                    checks += 1;
                    ("pong", Some(vec![id.clone(); usize::from(checks == 1)]))
                } else {
                    continue;
                };
                let input = json!({"device":"a".repeat(32),"state":state,"jobs":held});
                let input = Json(serde_json::from_value(input).unwrap());
                let _ = report(State(helper.clone()), RoutePath(id), input).await;
            }
        });
        let mut run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        run.pid = Some(7);
        let soon = || m.mac.until(Instant::now(), Duration::ZERO);
        let mut job = std::pin::pin!(dispatch_job(&m, &run, &[], Instant::now(), soon()));
        // After a `CHECK` without its result, its own room-cli, and only that one, hears when it was picked up.
        assert!(tokio::time::timeout(CHECK * 3 / 2, &mut job).await.is_err());
        let running = m.mac.progress(Some(7)).expect("silent");
        assert!(
            running.starts_with("The computer \"PC\" picked up this command at "),
            "{running}"
        );
        assert!(running.contains("UTC (job ") && m.mac.progress(Some(8)).is_none());
        // A helper that no longer holds it will never send its result.
        let (lost, _) = tokio::time::timeout(CHECK * 5, job).await.unwrap().unwrap();
        assert_eq!(
            (&lost["state"], &lost["message"]),
            (&json!("lost"), &json!(gone(Some("windows"))))
        );
        assert!(lost["job"].is_string() && m.mac.progress(Some(7)).is_none());
        // One that doesn't answer keeps waiting, with its stream left alone, and still gets its late result.
        let mut job = std::pin::pin!(dispatch_job(&m, &run, &[], Instant::now(), soon()));
        assert!(tokio::time::timeout(CHECK * 5, &mut job).await.is_err());
        let id = (m.mac.jobs.lock().unwrap().iter())
            .find_map(|(id, j)| j.result.is_none().then(|| id.clone()));
        let done = json!({"device":a,"state":"done","code":0,"stdout":"6f6b"});
        let done = Json(serde_json::from_value(done).unwrap());
        let done = report(State(m.clone()), RoutePath(id.unwrap()), done);
        assert!(done.await.is_ok());
        assert_eq!(job.await.unwrap().0["stdout"], "6f6b");
        let seen = seen.lock().unwrap().clone();
        let stale = (m.mac.devices.lock().unwrap()[&a].stream.as_ref()).is_none_or(|s| s.stale);
        assert!(
            !stale
                && !seen
                    .iter()
                    .any(|e| e.contains("event: pair") || e.contains("event: cancel"))
        );
        // A stream more than half full gets no check, so its jobs, stops and `pair` still find room.
        let (events, mut unread) = mpsc::channel(8);
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(stream(1, events.clone()));
        for _ in 0..4 {
            events.try_send(Ok(Event::default().event("job"))).unwrap();
        }
        let checked = || {
            m.mac
                .check(&a, (1, "1-1", Instant::now() - CHECK), &mut None);
            events.capacity()
        };
        assert_eq!(checked(), 4);
        unread.recv().await;
        assert_eq!(checked(), 4);
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    #[tokio::test]
    async fn a_remembered_pick_survives_a_restart_and_waits_for_its_computer() {
        // #3007: a sandbox's sleep restarts Core, which forgot Remember and asked again with two computers online.
        let config = pick_config();
        let dir = config.state_dir.clone();
        let m = super::Manager::open(config.clone()).unwrap();
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let key = format!("ssh-ed25519 {}", "A".repeat(68));
        let device =
            |d: &str| serde_json::from_value(serde_json::json!({"device":d,"public_key":key}));
        let pair = |d: &str| m.previews.pair(device(d).unwrap());
        let restart = || crate::preview::Previews::open(&config).unwrap();
        let run: super::Run =
            serde_json::from_value(serde_json::json!({"command":"true"})).unwrap();
        let choose =
            || super::pick::choose(&m, super::Peer(None, None), &run, std::time::Instant::now());
        let (picked, remembered) = (Some(super::pick::PICKED), Some(a.clone()));
        pair(&a).unwrap();
        // A plain pick is never saved, and ends when its computer is gone with at most one other online, as before.
        m.previews.pin(&a, false, None);
        assert!(restart().pinned().is_none() && restart().remembered().is_none());
        assert!(choose().await.unwrap().is_none() && m.previews.pinned().is_none());
        m.previews.pin(&a, true, None);
        // A restart keeps it but pins nothing, so other computers pair and preview as usual until a command needs it.
        let after = restart();
        assert!(
            after.pinned().is_none() && after.remembered().map(|p| p.device.clone()) == remembered
        );
        // Another computer asking for jobs or to pair, even with Mac access off, never ends it.
        let asks = serde_json::from_value(serde_json::json!({"device":b})).unwrap();
        let stream = super::stream(
            axum::extract::State(m.clone()),
            axum::extract::Query(asks),
            Default::default(),
        );
        assert!(stream.await.is_err());
        assert!(pair(&b).is_err() && m.previews.pinned() == remembered);
        // Still away after the wait, with no card to ask: the usual refusal, never a run on the other computer.
        let refused = choose().await.unwrap_err().1;
        assert!(
            refused.starts_with("Mac unavailable")
                && m.previews.remembered().map(|p| p.device.clone()) == remembered
        );
        // One whose stream is open but went quiet still gets the command, as any paired computer's does.
        let (events, _jobs) = tokio::sync::mpsc::channel(1);
        m.mac.record_seen(&a, None, None, None, false);
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(super::StreamConn {
            generation: 0,
            boot: None,
            fetch: false,
            ping: false,
            back: false,
            paired: true,
            events,
            stale: true,
        });
        assert!(choose().await.unwrap().is_none());
        m.mac.devices.lock().unwrap().remove(&a);
        // A newer pick with Remember, from another command's card, ends a command's wait for the old one at once.
        let newer = async {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            m.previews.pin(&b, true, None);
        };
        let started = std::time::Instant::now();
        assert!(tokio::join!(choose(), newer).0.unwrap().is_none());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        assert!(
            m.previews.pinned() == Some(b.clone())
                && m.previews.remembered().map(|p| p.device.clone()) == Some(b.clone())
        );
        m.previews.pin(&a, true, None);
        // A command while only that one is online waits for the remembered one to come back and runs there, unasked.
        let back = async {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            m.mac.record_seen(&a, None, None, None, false);
            m.mac.touch();
        };
        assert_eq!(tokio::join!(choose(), back).0.unwrap(), picked);
        assert_eq!(m.previews.pinned(), remembered);
        // A plain pick of the other one while it was away keeps it remembered, also after a restart; once it is back,
        // the next task's command moves the pairing back to it.
        m.previews.pin(&b, false, None);
        pair(&b).unwrap();
        let after = restart();
        assert!(
            after.pinned().is_none() && after.remembered().map(|p| p.device.clone()) == remembered
        );
        // That pick covers only its own task's next step, such as a big copy's next piece.
        *m.mac.ended.lock().unwrap() = Some(std::time::Instant::now());
        assert!(choose().await.unwrap().is_none() && m.previews.pinned() == Some(b.clone()));
        let over = std::time::Instant::now().checked_sub(super::GRACE);
        *m.mac.ended.lock().unwrap() = over;
        // The pairing never moves back on its own from the Mac the user prompts from, or one with a preview open.
        *m.mac.using.lock().unwrap() = Some(b.clone());
        assert!(choose().await.is_err() && m.previews.paired(&b));
        *m.mac.using.lock().unwrap() = None;
        assert!(choose().await.unwrap() == picked && m.previews.pinned() == remembered);
        assert!(
            !m.previews.paired(&b)
                && m.previews.remembered().map(|p| p.device.clone()) == remembered
        );
        // A computer that signed out no longer holds the pick.
        m.previews.revoke(&a).unwrap();
        assert!(m.previews.pinned().is_none() && m.previews.remembered().is_none());
        assert!(restart().remembered().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A helper on `device` holding its job stream, paired or standby, that answers every probe and finishes every job.
    fn helper(m: &std::sync::Arc<super::Manager>, device: &str, name: &str, paired: bool) {
        use super::*;
        let (events, mut got) = mpsc::channel(8);
        let os = if paired { "macos" } else { "windows" };
        m.mac.record_seen(device, None, Some(name), Some(os), true);
        let generation = m.mac.next.fetch_add(1, Ordering::Relaxed);
        let (ping, stale, boot, fetch) = (true, false, None, false);
        let conn = StreamConn {
            generation,
            boot,
            fetch,
            ping,
            back: !paired,
            paired,
            events,
            stale,
        };
        m.mac
            .devices
            .lock()
            .unwrap()
            .get_mut(device)
            .unwrap()
            .stream = Some(conn);
        m.mac
            .devices
            .lock()
            .unwrap()
            .get_mut(device)
            .unwrap()
            .streamed = true;
        let (m, device) = (m.clone(), device.to_owned());
        tokio::spawn(async move {
            while let Some(Ok(event)) = got.recv().await {
                let jobs = m
                    .mac
                    .jobs
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(id, j)| (id.clone(), j.device == device && j.result.is_none()))
                    .collect::<Vec<_>>();
                let mine = jobs.into_iter().filter(|j| j.1).map(|(id, _)| (id, "done"));
                for (id, state) in [(ping_id(&format!("{event:?}")), "pong")]
                    .into_iter()
                    .chain(mine)
                {
                    let input = serde_json::from_value(json!({"device":device,"state":state}));
                    let _ = report(State(m.clone()), RoutePath(id), Json(input.unwrap())).await;
                }
            }
        });
    }

    /// The MacBook Pro (`a`) holds the pairing and sends prompts; the Windows PC (`b`) holds a standby stream.
    fn two_computers(chosen: Option<&str>) -> (std::sync::Arc<super::Manager>, std::path::PathBuf) {
        use super::*;
        let config = pick_config();
        if let Some(device) = chosen {
            let saved = json!({"device":device,"label":"Windows PC"}).to_string();
            std::fs::write(config.state_dir.join("previews/pinned.json"), saved).unwrap();
        }
        let (m, a) = (Manager::open(config.clone()).unwrap(), "a".repeat(32));
        *m.mac.since.lock().unwrap() = Instant::now() - FRESH;
        let key = format!("ssh-ed25519 {}", "A".repeat(68));
        m.previews
            .pair(serde_json::from_value(json!({"device":a,"public_key":key})).unwrap())
            .unwrap();
        helper(&m, &a, "MacBook Pro", true);
        helper(&m, &"b".repeat(32), "Windows PC", false);
        *m.mac.using.lock().unwrap() = Some(a);
        (m, config.state_dir)
    }

    /// Where a command runs: the device that finished it. Counted as waiting, as `local_run` does.
    async fn ran(m: &std::sync::Arc<super::Manager>) -> super::Result<String> {
        use super::*;
        let _waiting = Waiting::start(&m.mac);
        let run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        let began = Instant::now();
        let wait = pick::choose(m, Peer(None, None), &run, began).await?;
        let until = m.mac.until(began, wait.unwrap_or_default());
        let done = dispatch_job(m, &run, &[], Instant::now(), until).await?;
        Ok(done.1.unwrap())
    }

    /// The ID a `ping` event asks about, which a helper's answer names.
    fn ping_id(event: &str) -> String {
        let id = event
            .split(r#"\"id\":\""#)
            .nth(1)
            .and_then(|id| id.split('\\').next());
        id.unwrap_or("ping").to_owned()
    }

    async fn status(m: &std::sync::Arc<super::Manager>) -> serde_json::Value {
        use super::*;
        let agent = Peer(m.previews.agent().map(|(_, uid)| uid), None);
        local_status(State(m.clone()), ConnectInfo(agent))
            .await
            .unwrap()
            .0
    }

    #[tokio::test]
    async fn a_fresh_core_waits_for_the_computer_the_user_writes_from() {
        // #3578: the user types on the MacBook, but the Windows PC's minute check finds the new sandbox and pairs first.
        use super::*;
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let key = format!("ssh-ed25519 {}", "A".repeat(68));
        let mut headers = axum::http::HeaderMap::new();
        headers.insert("x-cloudroom-mac-device", a.parse().unwrap());
        let run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        let fresh = |config| {
            let m = Manager::open(config).unwrap();
            m.mac.note_using(&headers, &m.previews);
            m
        };
        let pc = |m: &Arc<Manager>| {
            let device = serde_json::from_value(json!({"device":b,"public_key":key}));
            m.previews.pair(device.unwrap()).unwrap();
            helper(m, &b, "Windows PC", true);
            m.mac.touch();
        };
        let dirs = [pick_config(), pick_config(), pick_config()];
        let m = fresh(dirs[0].clone());
        // Both found it at once: the MacBook's helper was turned away before the PC paired, so it never connected.
        m.mac
            .record_seen(&a, None, Some("MacBook Pro"), Some("macos"), true);
        let late = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            pc(&m);
            tokio::time::sleep(Duration::from_millis(200)).await;
            helper(&m, &a, "MacBook Pro", false);
            m.mac.touch();
        };
        let choose = pick::choose(&m, Peer(None, None), &run, Instant::now());
        assert_eq!(tokio::join!(choose, late).0.unwrap(), Some(pick::PICKED));
        assert!(m.previews.pinned() == Some(a.clone()) && !m.previews.paired(&b));
        // The PC came after 1.5 s and nobody can ask: `home` waits for the MacBook within the same deadline (`BACK`).
        let m = fresh(dirs[1].clone());
        let began = Instant::now();
        let late = async {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            pc(&m);
        };
        let refused = tokio::join!(pick::choose(&m, Peer(None, None), &run, began), late).0;
        assert!(refused.unwrap_err().1.starts_with("Mac unavailable"));
        assert!(began.elapsed() < Duration::from_millis(2900));
        // The MacBook's app says it can't connect: as before, the command runs on the PC once it pairs.
        let m = fresh(dirs[2].clone());
        let report = json!({"access":"full","problem":"proxy refused","device":a});
        let report = (serde_json::from_value(report).unwrap(), Instant::now());
        m.mac
            .reports
            .lock()
            .unwrap()
            .insert(Some(a.clone()), report);
        let late = async {
            tokio::time::sleep(Duration::from_millis(100)).await;
            pc(&m);
        };
        assert_eq!(tokio::join!(ran(&m), late).0.unwrap(), b);
        for dir in dirs {
            let _ = std::fs::remove_dir_all(dir.state_dir);
        }
    }

    #[tokio::test]
    async fn commands_follow_the_chosen_computer_while_the_pairing_stays() {
        // #3999: the user names a computer, and its own stream takes the commands. The MacBook keeps the pairing.
        use super::*;
        let (m, dir) = two_computers(None);
        let (a, b, c) = ("a".repeat(32), "b".repeat(32), "c".repeat(32));
        let switch = |to: &'static str| pick::switch_to(&m, "cr_person", to);
        // A caller outside a thread's agent, such as a loop's script, could skip the loop rule.
        let agent = Peer(m.previews.agent().map(|(_, uid)| uid), None);
        let input = Json(json!({"to":"windows"}));
        let outside = pick::switch(State(m.clone()), ConnectInfo(agent), input).await;
        assert!(outside.unwrap_err().1.contains("agent's own shell"));
        switch("windows").await.unwrap();
        let (one, two) = tokio::join!(ran(&m), ran(&m));
        assert!(one.unwrap() == b && two.unwrap() == b && m.previews.paired(&a));
        // Its helper says when it is back (`back`), so the thread may wait for it. The MacBook's older one doesn't.
        let waits_for = || m.previews.awaitable();
        m.previews.remember(&b, None, None, false); // Picked again while away: still waits.
        assert_eq!(waits_for(), Some((b.clone(), "Windows PC".into())));
        let status = status(&m).await;
        assert_eq!(
            (&status["mac"], &status["os"]),
            (&json!("Windows PC"), &json!("windows"))
        );
        assert_eq!(status["computers"].as_array().map(Vec::len), Some(2));
        switch("MACBOOK").await.unwrap();
        assert_eq!(waits_for(), None);
        assert_eq!(ran(&m).await.unwrap(), a);
        // Unknown, ambiguous, a name twice, and a blank one (never a nameless computer) change nothing and list what
        // is online; the ID works.
        helper(&m, &c, "Windows PC", false);
        helper(&m, &"d".repeat(32), "", false);
        for to in ["linux", "o", "windows pc", " "] {
            let refused = switch(to).await.unwrap_err().1;
            let c = r#"{"id":"cccccccccccc","name":"Windows PC","os":"windows"}"#;
            assert!(refused.contains(c), "{refused}");
        }
        assert_eq!(ran(&m).await.unwrap(), a);
        switch("CCCCCCCCCCCC").await.unwrap();
        switch("CCCCCCCCCCCC").await.unwrap();
        assert_eq!(ran(&m).await.unwrap(), c);
        // The chat says so on each change. An unattended loop run stays on its loop's computer (David, 2026-12-17).
        let notes = m.records("cr_person", 0).await.unwrap();
        let notes = notes
            .iter()
            .filter(|r| r.kind == "computer_switched")
            .map(|r| &r.data["text"]);
        assert_eq!(
            notes.collect::<Vec<_>>(),
            [
                "Switched to Windows PC",
                "Switched to MacBook Pro",
                "Switched to Windows PC"
            ]
        );
        let start =
            json!({"request_id":"auto_1_p","command":"start","state":"accepted","input":{}});
        m.note("cr_auto_s", "receipt", start).unwrap();
        let refused = pick::switch_to(&m, "cr_auto_s", "macbook")
            .await
            .unwrap_err();
        assert!(refused.1.starts_with("An unattended loop run"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_chosen_computer_keeps_its_commands_after_a_restart_and_while_away() {
        // An earlier Core saved the Windows PC as the user's choice; the user now types on the MacBook. Nothing to ask
        // and nothing to wait for: the pairing can't move off the MacBook, and needn't.
        use super::*;
        let (a, b) = ("a".repeat(32), "b".repeat(32));
        let (m, dir) = two_computers(Some(&b));
        let quick = tokio::time::timeout(Duration::from_millis(500), ran(&m)).await;
        assert!(quick.unwrap().unwrap() == b && m.previews.paired(&a));
        // Away, it never runs on the other computer, and the refusal names it, even unseen since the restart.
        m.mac.devices.lock().unwrap().remove(&b);
        assert!(ran(&m).await.unwrap_err().1.contains("\"Windows PC\""));
        let run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        let refused = dispatch_job(
            &m,
            &run,
            &[],
            Instant::now(),
            m.mac.until(Instant::now(), Duration::ZERO),
        )
        .await;
        assert!(refused.unwrap_err().1.contains("\"Windows PC\""));
        assert!(!m.mac.jobs.lock().unwrap().values().any(|j| j.device == a));
        // A plain pick of the MacBook meanwhile covers only its task; then the PC, back, takes over again.
        pick::pin(&m, &a, false);
        assert_eq!(ran(&m).await.unwrap(), a);
        // After it, the chosen one is back in charge, so `mac status` no longer reports the MacBook.
        *m.mac.ended.lock().unwrap() = Instant::now().checked_sub(GRACE);
        assert_eq!(pick::chosen(&m), Some(b.clone()));
        let status = status(&m).await;
        assert!(
            status["os"].is_null()
                && status["reason"]
                    .as_str()
                    .unwrap()
                    .contains("\"Windows PC\"")
        );
        *m.mac.ended.lock().unwrap() = Some(Instant::now());
        helper(&m, &b, "Windows PC", false);
        assert_eq!(ran(&m).await.unwrap(), a, "still the same task");
        *m.mac.ended.lock().unwrap() = Instant::now().checked_sub(GRACE);
        assert_eq!(ran(&m).await.unwrap(), b);
        assert!(m.previews.pinned().is_none() && m.previews.paired(&a));
        // Remember on a computer that is offline waits for it and leaves the pairing and its previews alone.
        let e = "e".repeat(32);
        assert!(pick::pin(&m, &e, true).is_some() && m.previews.paired(&a));
        assert_eq!(m.previews.remembered().unwrap().device, e);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A Core with no Mac connected whose website answers `/mac` (#4152) after `delay` ms with Mac access off for its
    /// loop (`on` false), on, or HTTP 500 (`down`), counting calls.
    struct Away {
        m: std::sync::Arc<super::Manager>,
        on: std::sync::Arc<std::sync::atomic::AtomicBool>,
        down: std::sync::Arc<std::sync::atomic::AtomicBool>,
        delay: std::sync::Arc<std::sync::atomic::AtomicU64>,
        calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    }
    async fn away(name: &str) -> Away {
        use super::*;
        use axum::routing::post;
        let site = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", site.local_addr().unwrap());
        let (on, down) = (
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
        );
        let (delay, calls) = (Arc::new(AtomicU64::new(0)), Arc::new(AtomicUsize::new(0)));
        let site_state = (on.clone(), down.clone(), delay.clone(), calls.clone());
        let routes = Router::new().route(
            "/mac",
            post(move || async move {
                let (on, down, delay, calls) = site_state;
                calls.fetch_add(1, Ordering::Relaxed);
                tokio::time::sleep(Duration::from_millis(delay.load(Ordering::Relaxed))).await;
                if down.load(Ordering::Relaxed) {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                let allow = on.load(Ordering::Relaxed);
                Json(json!({"secrets":[],"allow_mac":allow,"found":true,"environment":null}))
                    .into_response()
            }),
        );
        tokio::spawn(async move { axum::serve(site, routes).await });
        let dir =
            std::env::temp_dir().join(format!("cloudroom-4152-{name}-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("previews")).unwrap();
        let setup = json!({"socket":dir.join("p.sock"),"agent_uid":0,"tunnel":true});
        std::fs::write(dir.join("previews/setup.json"), setup.to_string()).unwrap();
        let m = Manager::open(crate::config::Config {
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
        })
        .unwrap();
        *m.mac.since.lock().unwrap() = Instant::now() - FRESH;
        Away {
            m,
            on,
            down,
            delay,
            calls,
        }
    }
    const LOOP_OFF: &str = crate::helper::jobs::KEPT_OFF;

    #[tokio::test]
    async fn an_away_mac_names_a_loop_with_mac_access_off() {
        // #4152: with the Mac asleep, `mac status` blamed the Mac for a loop whose Mac access is off.
        use super::*;
        let Away { m, on, .. } = away("status").await;
        let reason = async || {
            let status = local_status(State(m.clone()), ConnectInfo(Peer(Some(0), None))).await;
            status.unwrap().0["reason"].as_str().unwrap().to_owned()
        };
        assert!(reason().await.starts_with(LOOP_OFF));
        let run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        let refused = dispatch_job(
            &m,
            &run,
            &[],
            Instant::now(),
            m.mac.until(Instant::now(), Duration::ZERO),
        )
        .await;
        assert!(refused.unwrap_err().1.starts_with(LOOP_OFF));
        // With Mac access on, an away Mac is still the reason, as before.
        on.store(true, Ordering::Relaxed);
        m.mac.granted();
        assert!(reason().await.starts_with("Mac unavailable"));
    }

    #[tokio::test]
    async fn a_mac_that_never_answers_or_a_remembered_one_away_names_it_too() {
        use super::*;
        let Away { m, .. } = away("quiet").await;
        let a = "a".repeat(32);
        // A sleeping Mac's stream stays open but never confirms the job: retired, then the loop's settings are named.
        let (events, mut jobs) = mpsc::channel(4);
        m.mac.record_seen(&a, None, None, None, false);
        m.mac.devices.lock().unwrap().get_mut(&a).unwrap().stream = Some(StreamConn {
            generation: 0,
            boot: None,
            fetch: false,
            ping: false,
            back: false,
            paired: true,
            events,
            stale: false,
        });
        let run: Run = serde_json::from_value(json!({"command":"true"})).unwrap();
        let refused = dispatch_job(
            &m,
            &run,
            &[],
            Instant::now(),
            m.mac.until(Instant::now(), Duration::ZERO),
        )
        .await;
        assert!(jobs.try_recv().is_ok() && m.mac.jobs.lock().unwrap().is_empty());
        assert!(refused.unwrap_err().1.starts_with(LOOP_OFF));
        // A remembered computer that stays away, with no card to ask.
        m.mac.devices.lock().unwrap().remove(&a);
        let key = format!("ssh-ed25519 {}", "A".repeat(68));
        let device = serde_json::from_value(json!({"device":a,"public_key":key})).unwrap();
        m.previews.pair(device).unwrap();
        m.previews.pin(&a, true, None);
        let refused = pick::choose(&m, Peer(None, None), &run, Instant::now())
            .await
            .unwrap_err();
        assert!(refused.1.starts_with(LOOP_OFF), "{}", refused.1);
    }

    #[tokio::test]
    async fn a_waiting_command_has_its_computer_called_until_it_connects() {
        use super::*;
        let Away { m, calls, .. } = away("ask").await;
        // The first call gets lost. The second one brings the computer, and nothing calls it after that.
        let command = async || match calls.load(Ordering::Relaxed) {
            2 => Ok(()),
            _ => Err(Failure(away::AWAY, "It is away.".into())),
        };
        let computer = async {
            while calls.load(Ordering::Relaxed) < 2 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            m.mac.touch();
            std::future::pending().await
        };
        let settled = away::settle(&m, Peer(None, None), Instant::now(), command);
        let done = tokio::select! { done = settled => done, never = computer => never };
        assert!(done.is_ok());
        tokio::time::sleep(away::ASK * 2).await;
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn callers_at_once_share_one_website_call() {
        use super::*;
        let Away {
            m, delay, calls, ..
        } = away("once").await;
        delay.store(200, Ordering::Relaxed);
        let all = tokio::join!(kept_off(&m), kept_off(&m), kept_off(&m));
        assert!(
            [all.0, all.1, all.2]
                .iter()
                .all(|w| w.is_some_and(|w| w.starts_with(LOOP_OFF)))
        );
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn a_caller_that_gives_up_still_saves_the_answer() {
        use super::*;
        let Away {
            m, delay, calls, ..
        } = away("gone").await;
        delay.store(300, Ordering::Relaxed);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), kept_off(&m))
                .await
                .is_err()
        );
        // The next caller waits for the same call, and so does any within the minute.
        assert!(kept_off(&m).await.is_some_and(|w| w.starts_with(LOOP_OFF)));
        assert!(kept_off(&m).await.is_some_and(|w| w.starts_with(LOOP_OFF)));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn a_failed_website_call_is_not_retried_for_a_minute() {
        use super::*;
        let Away { m, down, calls, .. } = away("down").await;
        down.store(true, Ordering::Relaxed);
        assert_eq!((kept_off(&m).await, kept_off(&m).await), (None, None));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn a_grant_while_asking_drops_the_old_denial() {
        use super::*;
        let Away {
            m, delay, calls, ..
        } = away("grant").await;
        delay.store(300, Ordering::Relaxed);
        let asking = tokio::spawn({
            let m = m.clone();
            async move { kept_off(&m).await }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        m.mac.granted();
        assert_eq!(asking.await.unwrap(), None);
        assert!(m.mac.scope.lock().unwrap().saved.is_none());
        // The next call asks again.
        assert!(kept_off(&m).await.is_some_and(|w| w.starts_with(LOOP_OFF)));
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn cut_output_fails_a_successful_command_but_keeps_a_failed_ones_code() {
        // #1817: a shell check must not take output cut at 16 MiB as complete.
        for (code, truncated, want) in [(0, true, 1), (3, true, 3), (0, false, 0)] {
            let value = serde_json::json!({"state":"done","code":code,"stdout":"","stderr":"","truncated":truncated});
            assert_eq!(
                super::print_result(value).await.unwrap(),
                want,
                "{code} {truncated}"
            );
        }
    }

    #[tokio::test]
    async fn subcommand_help_prints_usage_but_run_passes_it_after_the_command() {
        let cli = |words: &str| {
            let args = format!("--socket /nonexistent/mac.sock {words}");
            async move { super::cli(&args.split(' ').map(String::from).collect::<Vec<_>>()).await }
        };
        for words in [
            "-h",
            "run --help",
            "run --write -h",
            "pull --help",
            "push -h",
            "push x --help",
            "status --help",
            "result -h",
        ] {
            assert_eq!(cli(words).await.unwrap(), 0, "{words}");
        }
        // The missing socket proves it went to the Mac.
        let error = cli("run ls --help").await.unwrap_err().to_string();
        assert!(error.contains("not installed"), "{error}");
        // #3899: `--` ends the flags, so it is never the command, and a flag after it is.
        let error = cli("run --write --").await.unwrap_err().to_string();
        assert!(error.starts_with("room-cli mac run"), "{error}");
        let error = cli("run -- --help").await.unwrap_err().to_string();
        assert!(error.contains("not installed"), "{error}");
        let error = cli("push /nonexistent/x").await.unwrap_err().to_string();
        assert!(error.starts_with("VM path /nonexistent/x: "), "{error}");
        let error = cli("push Cargo.toml/").await.unwrap_err().to_string();
        assert!(error.contains("not installed"), "{error}");
        // #1977: a Core that takes a request and never answers says so instead of leaving room-cli silent.
        let socket =
            std::env::temp_dir().join(format!("cloudroom-silent-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&socket);
        let _silent = tokio::net::UnixListener::bind(&socket).unwrap();
        let limit = Some(std::time::Duration::from_millis(200));
        let answer = super::request_within(socket.to_str().unwrap(), "GET", "/thread", None, limit);
        let error = answer.await.unwrap_err();
        let _ = std::fs::remove_file(&socket);
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut, "{error}");
    }

    #[tokio::test]
    async fn storage_checks_for_an_unlock_card_without_delaying_the_reply() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::time::{Duration, timeout};
        let socket = std::env::temp_dir().join(format!("storage-{}.sock", std::process::id()));
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let body = serde_json::json!({"action":"storage-usage"});
        let call = super::request(socket.to_str().unwrap(), "POST", "/storage", Some(body));
        let core = async {
            let (mut usage, _) = listener.accept().await.unwrap();
            let mut buf = [0; 512];
            while !buf.contains(&b'}') {
                assert!(usage.read(&mut buf).await.unwrap() > 0);
            }
            let probe = timeout(Duration::from_secs(8), listener.accept()).await;
            std::fs::remove_file(&socket).unwrap();
            let (mut card, _) = probe.expect("storage waited silently").unwrap();
            card.read_exact(&mut buf[..10]).await.unwrap();
            assert_eq!(&buf[..10], b"GET /card ");
            usage
                .write_all(b"HTTP/1.1 200 OK\r\n\r\n{\"bytes\":12}")
                .await
                .unwrap();
            card
        };
        let (reply, _pending_card) = tokio::join!(timeout(Duration::from_secs(10), call), core);
        assert_eq!(reply.unwrap().unwrap()["bytes"], 12);
    }

    #[tokio::test]
    async fn a_computer_command_says_once_that_it_still_runs() {
        // #382: `mac run` printed nothing at all while its command ran for minutes on the user's computer.
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let socket = std::env::temp_dir().join(format!("running-{}.sock", std::process::id()));
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        let (asked, old) = (
            AtomicUsize::new(0),
            std::sync::atomic::AtomicBool::new(true),
        );
        let core = async {
            loop {
                let (mut card, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(card.read_u8().await.unwrap());
                }
                assert!(head.starts_with(b"GET /card "));
                // It starts only after the 36 asks (3 minutes) a card gets, as after a long pick.
                let (status, reply) = if old.load(Ordering::Relaxed) {
                    asked.fetch_add(1, Ordering::Relaxed);
                    ("404 Not Found", r#"{"error":"Not found"}"#)
                } else if asked.fetch_add(1, Ordering::Relaxed) < 36 {
                    ("200 OK", r#"{"line":null,"unlock":null,"running":null}"#)
                } else {
                    (
                        "200 OK",
                        r#"{"line":null,"unlock":null,"running":"The Mac picked up this command at 10:00:00 UTC (job 1-2)."}"#,
                    )
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\n\r\n",
                    reply.len()
                );
                let _ = card.write_all(format!("{head}{reply}").as_bytes()).await;
            }
        };
        let mut core = std::pin::pin!(core);
        let card = || {
            tokio::time::timeout(
                std::time::Duration::from_secs(30),
                super::show_card(socket.to_str().unwrap(), "line"),
            )
        };
        // A Core without `/card` (an older one) never says it: room-cli asks 36 times (3 minutes), as for a card.
        let none = tokio::select! { none = card() => none, () = &mut core => unreachable!() };
        assert!(none.is_ok() && !super::RUNNING.load(Ordering::Relaxed));
        assert_eq!(asked.swap(0, Ordering::Relaxed), 36);
        old.store(false, Ordering::Relaxed);
        let shown = tokio::select! { shown = card() => shown, () = &mut core => unreachable!() };
        std::fs::remove_file(&socket).unwrap();
        // It stops checking once said, and a big copy's later pieces don't say it again.
        assert!(shown.is_ok() && super::RUNNING.load(Ordering::Relaxed));
        assert_eq!(asked.load(Ordering::Relaxed), 37);
    }

    /// #5750: a Cloud agent tried to turn on App control and Chrome scripting itself while its approval card waited.
    /// The user's computer (a fake helper here) answers pending or missing, and the reply says only the user can allow it.
    #[tokio::test]
    async fn a_pending_or_missing_permission_tells_the_agent_to_wait_for_the_user() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let socket = std::env::temp_dir().join(format!("cloudroom-cu-{}.sock", std::process::id()));
        for (code, reply) in [
            (
                3,
                r#"{"error":"approval_pending","message":"Cloudroom is asking the user to allow Computer Use in this thread. Tell the user, then run the same command again. Do not end your turn."}"#,
            ),
            (
                1,
                r#"{"error":"permissions_missing","message":"macOS doesn't let Cloudroom control apps yet. Ask the user to click Grant next to App control in Settings > Plugins > Computer Use (or run `room-cli computer-use setup` while they watch), then retry."}"#,
            ),
            (
                1,
                r#"{"error":"app_denied","message":"The user denied Computer Use access in this thread. Do not retry; ask the user what to do instead."}"#,
            ),
            (
                3,
                r#"{"error":"setup_pending","message":"Cloudroom is showing the Browser control setup card for Google Chrome. Tell the user to finish the steps and click Check & retry, then run `room-cli mac computer-use setup --browser` again. Do not end your turn."}"#,
            ),
            (0, r#"{"ok":true}"#),
        ] {
            let _ = std::fs::remove_file(&socket);
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            let helper = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut seen = Vec::new();
                let mark = loop {
                    let mut chunk = [0; 4096];
                    let n = stream.read(&mut chunk).await.unwrap();
                    assert!(n > 0, "no mark in the job");
                    seen.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&seen);
                    if let Some(at) = text.find("cloudroom-computer-use-")
                        && text.len() >= at + 39
                    {
                        break text[at..at + 39].to_owned();
                    }
                };
                let stdout = format!("Last login: today\n{mark}\n{reply}\n");
                let job = serde_json::json!({"state": "done", "code": code, "stdout": super::hex(stdout.as_bytes()), "stderr": ""});
                let answer =
                    format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{job}");
                stream.write_all(answer.as_bytes()).await.unwrap();
            });
            let args = ["call", "click", "{}"].map(String::from);
            let job =
                super::computer_use_job(socket.to_str().unwrap(), &args, Ok("thr_test".into()))
                    .await
                    .unwrap();
            helper.await.unwrap();
            assert_eq!(job["code"], code);
            let stdout = super::unhex(job["stdout"].as_str().unwrap()).unwrap();
            let got: serde_json::Value = serde_json::from_slice(&stdout).unwrap();
            let sent: serde_json::Value = serde_json::from_str(reply).unwrap();
            if code == 0 {
                assert_eq!(got, sent);
                continue;
            }
            let message = got["message"].as_str().unwrap();
            assert_eq!(got["error"], sent["error"]);
            assert!(
                message.starts_with(sent["message"].as_str().unwrap()),
                "{message}"
            );
            assert!(
                message.contains("Only the user") && message.contains("room-cli mac run"),
                "{message}"
            );
        }
        let _ = std::fs::remove_file(&socket);
    }

    /// #4089: a plain-text or empty error from Core shows its status and text, not a JSON parse error.
    #[tokio::test]
    async fn non_json_error_shows_status_and_text() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let socket =
            std::env::temp_dir().join(format!("cloudroom-text-{}.sock", std::process::id()));
        for (response, want) in [
            (
                "HTTP/1.1 422 Unprocessable Entity\r\ncontent-type: text/plain\r\n\r\nunknown field `x`",
                "422 Unprocessable Entity: unknown field `x`",
            ),
            (
                "HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n",
                "502 Bad Gateway with no message",
            ),
            (
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 64\r\n\r\n{\"FAKE_KEY\":\"fake-secret-value",
                "200 OK with a reply room-cli couldn't read",
            ),
        ] {
            let _ = std::fs::remove_file(&socket);
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let _ = stream.read(&mut [0; 4096]).await;
                stream.write_all(response.as_bytes()).await.unwrap();
            });
            let error = super::request(socket.to_str().unwrap(), "POST", "/automation", None)
                .await
                .unwrap_err()
                .to_string();
            server.await.unwrap();
            assert!(
                error.contains(want) && !error.contains("fake-secret"),
                "{error}"
            );
        }
        let _ = std::fs::remove_file(&socket);
    }

    /// #210: a 200 JSON reply carrying a top-level `error` field (like a child's status) succeeds,
    /// while 4xx/5xx JSON replies fail with their `error` message.
    #[tokio::test]
    async fn status_code_decides_whether_json_error_field_fails_request() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let socket =
            std::env::temp_dir().join(format!("cloudroom-status-{}.sock", std::process::id()));

        let send = |response: &'static str| {
            let socket = socket.clone();
            async move {
                let _ = std::fs::remove_file(&socket);
                let listener = tokio::net::UnixListener::bind(&socket).unwrap();
                let server = tokio::spawn(async move {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let _ = stream.read(&mut [0; 4096]).await;
                    stream.write_all(response.as_bytes()).await.unwrap();
                });
                let result =
                    super::request(socket.to_str().unwrap(), "GET", "/children/c1", None).await;
                server.await.unwrap();
                result
            }
        };

        let ok = send(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"id\":\"c1\",\"state\":\"sleeping\",\"error\":\"usage limit reached\"}",
        )
        .await
        .expect("200 reply with top-level error field should succeed");
        assert_eq!(ok["id"], "c1");
        assert_eq!(ok["error"], "usage limit reached");

        let err = send(
            "HTTP/1.1 409 Conflict\r\ncontent-type: application/json\r\n\r\n{\"error\":\"child is busy\"}",
        )
        .await
        .expect_err("409 reply with error field should fail");
        assert_eq!(err.to_string(), "child is busy");

        let redirect = send(
            "HTTP/1.1 307 Temporary Redirect\r\ncontent-type: application/json\r\n\r\n{\"error\":\"redirected\"}",
        )
        .await
        .expect_err("3xx reply should fail");
        assert_eq!(redirect.to_string(), "redirected");

        let _ = std::fs::remove_file(&socket);
    }

    #[tokio::test]
    async fn access_unlock_blocks_unattended_loops_and_retries_on_human_approval() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let config = pick_config();
        let m = super::Manager::open(config.clone()).unwrap();
        let sid = "cr_auto_unlock_test";
        m.note(
            sid,
            "receipt",
            serde_json::json!({"request_id":"auto_1_p","command":"start","state":"accepted","input":{"harness":"codex"}}),
        )
        .unwrap();
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(super::pick::UNLOCK_ASK_HEADER, "1".parse().unwrap());
        let _stream = super::PickStream::open(m.clone(), sid.into(), &headers).unwrap();

        // Unattended loop session and own-sandbox loop subagents never show an unlock card.
        let sub_sid = "cr_sub_unlock_test";
        m.note(
            sub_sid,
            "receipt",
            serde_json::json!({"request_id":"sub_1_p","command":"start","state":"accepted","input":{"harness":"codex"}}),
        )
        .unwrap();
        let _sub_stream = super::PickStream::open(m.clone(), sub_sid.into(), &headers).unwrap();
        assert!(!m.interactive_human_turn(sid));
        assert!(!m.interactive_human_turn(sub_sid));
        for blocked_sid in [sid, sub_sid] {
            let err = crate::session::history::with_unlock(
                &m,
                Some(blocked_sid),
                "read another thread",
                Some("thr_x"),
                || async {
                    Err(crate::session::history::ApiError::Restricted(
                        "restricted".into(),
                    ))
                },
            )
            .await
            .unwrap_err();
            assert!(
                matches!(err, crate::session::history::ApiError::Status(403, _)),
                "{blocked_sid}: {err:?}"
            );
        }

        // Phone PWA UUID prompt marks the loop session interactive.
        m.note(
            sid,
            "receipt",
            serde_json::json!({"request_id":"11111111-2222-3333-4444-555555555555","command":"prompt","state":"accepted","input":{}}),
        )
        .unwrap();
        assert!(m.interactive_human_turn(sid));

        // Interactive approval retries the blocked call once and succeeds.
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_ref = calls.clone();
        let m_bg = m.clone();
        let responder = tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                let records = m_bg.records(sid, 0).await.unwrap();
                if let Some(id) = records
                    .iter()
                    .rev()
                    .find(|r| r.kind == "access_unlock_request" && r.data["state"] == "open")
                    .and_then(|r| r.data["id"].as_str())
                {
                    m_bg.mac.pick.ask_sent(id);
                    let line = super::pick::waiting(&m_bg.mac.pick, sid);
                    assert!(m_bg.mac.pick.answer_for_test(sid, id, true));
                    break line;
                }
            }
        });
        let value = crate::session::history::with_unlock(
            &m,
            Some(sid),
            "read another thread",
            Some("thr_x"),
            || {
                let n = calls_ref.fetch_add(1, Ordering::SeqCst);
                async move {
                    if n == 0 {
                        Err(crate::session::history::ApiError::Restricted(
                            "restricted".into(),
                        ))
                    } else {
                        Ok(serde_json::json!({"ok": true}))
                    }
                }
            },
        )
        .await
        .unwrap();
        assert_eq!(responder.await.unwrap(), None); // Not a card about a computer.
        assert_eq!(value["ok"], true);
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    // A child a loop run spawned (`cr_sub_*`, own sandbox) shows no unlock card until a person prompts it (#5005).
    #[tokio::test]
    async fn access_unlock_waits_for_a_person_in_agent_started_threads() {
        let config = pick_config();
        let m = super::Manager::open(config.clone()).unwrap();
        let sid = "cr_sub_0123456789abcdef0123456789abcdef";
        for (request, command) in [
            ("sub_0123456789abcdef0123456789abcdef", "start"),
            ("sub_0123456789abcdef0123456789abcdef_p", "prompt"),
        ] {
            let receipt = serde_json::json!({"request_id":request,"command":command,"state":"accepted","input":{"harness":"codex"}});
            m.note(sid, "receipt", receipt).unwrap();
        }
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(super::pick::UNLOCK_ASK_HEADER, "1".parse().unwrap());
        let _stream = super::PickStream::open(m.clone(), sid.into(), &headers).unwrap();
        let asked = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            super::pick::ask_access_unlock(&m, sid, "deploy", Some("unlock me")),
        )
        .await;
        let cards = m.records(sid, 0).await.unwrap();
        assert!(
            matches!(asked, Ok(None)) && !cards.iter().any(|r| r.kind == "access_unlock_request"),
            "an unprompted child opened an unlock card"
        );
        // The user's own message makes it interactive, as in a loop thread.
        let receipt = serde_json::json!({"request_id":"app_0123456789ab_1","command":"prompt","state":"accepted","input":{}});
        m.note(sid, "receipt", receipt).unwrap();
        assert!(m.interactive_human_turn(sid) && !m.unattended_loop(sid));
        // A first message keeps its `first_`/`fork_` ID; only the app's mark (`x-cloudroom-person`) on one the user typed
        // in a thread they made counts: an agent's launch, child or fork has none.
        for (sid, request, command, person) in [
            ("cr_launch_a", "launch_a_p", "prompt", false),
            ("cr_child_start", "first_thr_child", "prompt", false),
            ("cr_teleport_fork_agent", "fork_thr_agent", "rewind", false),
            ("cr_teleport_fork_user", "fork_thr_user", "rewind", true),
        ] {
            let start = serde_json::json!({"request_id":sid,"command":"start","state":"accepted","input":{}});
            let input = if person {
                serde_json::json!({"person":true})
            } else {
                serde_json::json!({})
            };
            let receipt = serde_json::json!({"request_id":request,"command":command,"state":"accepted","input":input});
            m.note(sid, "receipt", start).unwrap();
            m.note(sid, "receipt", receipt).unwrap();
            assert_eq!(m.interactive_human_turn(sid), person, "{sid}");
        }
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    // A child, launch or fork an unattended loop started (the `unattended` mark on its first message) shows no computer
    // pick until a person messages it; a continued session keeps the mark. Unmarked ones still ask (#232, #5005).
    #[tokio::test]
    async fn loop_started_threads_stay_unattended_until_a_person_prompts() {
        let config = pick_config();
        let m = super::Manager::open(config.clone()).unwrap();
        let receipt = |m: &super::Manager, sid: &str, request: &str, command: &str, input| {
            let data = serde_json::json!({"request_id":request,"command":command,"state":"accepted","input":input});
            m.note(sid, "receipt", data).unwrap();
        };
        for (sid, request, command, mark) in [
            ("cr_sub_m", "sub_m_p", "prompt", true),
            ("cr_fork_m", "fork_thr_m", "rewind", true),
            ("cr_sub_human", "sub_h_p", "prompt", false),
        ] {
            receipt(&m, sid, sid, "start", serde_json::json!({}));
            receipt(
                &m,
                sid,
                request,
                command,
                serde_json::json!({"unattended":mark}),
            );
            assert_eq!(m.unattended_loop(sid), mark, "{sid}");
        }
        receipt(
            &m,
            "cr_sub_m",
            "app_0123456789ab_1",
            "prompt",
            serde_json::json!({}),
        );
        assert!(!m.unattended_loop("cr_sub_m"));
        m.note(
            "cr_moved",
            "continued",
            serde_json::json!({"from":"cr_fork_m","unattended":true}),
        )
        .unwrap();
        assert!(m.unattended_loop("cr_moved"));
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }

    // A shared child goes by its own messages first: the user steering it makes it askable under an unprompted launch,
    // one marked at its start stays unattended when only its parent hears from the user, one from before #5005 goes by
    // its parent, and a loop turn running in the parent always wins (#5005).
    #[tokio::test]
    async fn shared_children_go_by_their_own_messages_first() {
        let config = pick_config();
        let m = super::Manager::open(config.clone()).unwrap();
        let note =
            |sid: &str, kind: &str, data: serde_json::Value| m.note(sid, kind, data).unwrap();
        let receipt = |sid: &str, request: &str, command: &str, input| {
            let data = serde_json::json!({"request_id":request,"command":command,"state":"accepted","input":input});
            note(sid, "receipt", data);
        };
        let user = |sid: &str| {
            receipt(
                sid,
                &format!("app_0123456789ab_{sid}"),
                "prompt",
                serde_json::json!({}),
            )
        };
        receipt("cr_launch_l", "cr_launch_l", "start", serde_json::json!({}));
        receipt(
            "cr_launch_l",
            "launch_l_p",
            "prompt",
            serde_json::json!({"unattended":true}),
        );
        for (child, mark) in [
            ("cr_child_steered", true),
            ("cr_child_quiet", true),
            ("cr_child_old", false),
        ] {
            let start = serde_json::json!({"parent_session":"cr_launch_l","unattended":mark});
            receipt(child, &child.replace("cr_", ""), "start", start);
        }
        user("cr_child_steered");
        let unattended =
            || ["cr_child_steered", "cr_child_quiet", "cr_child_old"].map(|c| m.unattended_loop(c));
        assert_eq!(unattended(), [false, true, true]);
        user("cr_launch_l");
        assert_eq!(unattended(), [false, true, false]);
        let run = serde_json::json!({"state":"running","request_id":"auto_0123456789abcdef0123456789abcdef_1"});
        note("cr_launch_l", "state", run);
        assert_eq!(unattended(), [true, true, true]);
        std::fs::remove_dir_all(config.state_dir).unwrap();
    }
}
