//! `room-cli mac pull` and `push`. Up to 15 MiB still travels in one Mac job. Bigger copies, up to
//! 2 GiB, go in 8 MiB pieces through the same jobs: staged in a Mac temp folder, then checked with SHA-256.
//! Every pull is checked with SHA-256 too.
//! Every piece of a copy runs the same command, with its number in stdin, so the Mac helper's Jev check
//! (ADR 0224) reviews one command per copy, not one per piece.
use super::{LIMIT, finished, hex, literal, quote, request, send_job};
use serde_json::{Value, json};
use std::{
    fs,
    hash::{BuildHasher, RandomState},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};

const MIB: u64 = 1024 * 1024;
/// The AWS CLI's multipart default, well inside one job's 16 MiB output.
const PIECE: u64 = 8 * MIB;
const MAX: u64 = 2048 * MIB;
const TRIES: u32 = 3;
/// The pack job's exit code when its archive is too big for one job and waits in a Mac temp folder.
const STAGED: i32 = 75;
/// One job's biggest pull, leaving room under its 16 MiB output for that text.
const SMALL: u64 = LIMIT as u64 - MIB;
/// SHA-256 of stdin on macOS and Linux.
const SHA: &str = "{ sha256sum 2>/dev/null || shasum -a 256; } | cut -c1-64";
/// Read-only Mac commands may write in /tmp only under this name and a pull's `MARK` (the Mac helpers' READ_ONLY).
const MKTEMP: &str = "mktemp -d /tmp/cloudroom.XXXXXX";
/// Starts each pull's random mark, the line its archive follows.
const MARK: &str = "cloudroom-copy-";
/// Turns a source `$p` of `.`, `..`, `dir/.`, or `link/` into the real folder it names, and its entry name into
/// `$n`, as `realpath` would.
const RESOLVE: &str = "case $p in */) [ -L \"${p%/}\" ] && p=$p.;; esac; \
     case $(basename -- \"$p\") in .|..) p=$(cd -P -- \"$p\" >/dev/null && pwd -P) || exit 1;; esac; n=$(basename -- \"$p\");";

pub(super) async fn pull(socket: &str, source: &str, target: &str) -> io::Result<i32> {
    // A pull's data follows its own line with a fresh random mark: a login shell's startup text can come first, or
    // a logout's after (#1012). The Mac temp folder is named after the same mark, so cleanup never trusts the output.
    let mut random = [0; 8];
    fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    let mark = format!("{MARK}{}", hex(&random));
    let dir = format!("/tmp/{mark}");
    let copy = copy_in(socket, source, target, &mark, &dir);
    stoppable(socket, Some(&dir), copy).await
}

/// A copy a disconnect cut off says to run it again, only once the whole copy fails: a piece retries first (#1936).
fn rerun(error: io::Error) -> io::Error {
    match error.kind() {
        io::ErrorKind::ConnectionAborted => io::Error::other(
            "The Mac disconnected during this copy, so nothing was copied. Run the copy again once room-cli mac status shows the Mac connected.",
        ),
        _ => error,
    }
}

/// Runs a copy until it ends or `kill` stops room-cli (SIGTERM, #1274). Stopping drops the copy: its VM temp files go,
/// and Core stops its Mac job. A pull's Mac temp folder (`dir`) goes too, within 10 s; a second SIGTERM skips that.
/// SIGINT and SIGHUP stay as they are: a shell's `&` or `nohup` may ignore them, and a handler would undo that.
pub(super) async fn stoppable(
    socket: &str,
    dir: Option<&str>,
    copy: impl Future<Output = io::Result<i32>>,
) -> io::Result<i32> {
    use tokio::signal::unix::{SignalKind, signal};
    let Ok(mut term) = signal(SignalKind::terminate()) else {
        return copy.await.map_err(rerun);
    };
    tokio::select! {
        copied = copy => return copied.map_err(rerun),
        _ = term.recv() => {},
    }
    if let Some(dir) = dir {
        let clean = tokio::time::timeout(
            Duration::from_secs(10),
            job(socket, format!("rm -rf {dir}"), &[], false),
        );
        tokio::select! {
            _ = clean => {},
            _ = term.recv() => {},
        }
    }
    Ok(143)
}

async fn copy_in(
    socket: &str,
    source: &str,
    target: &str,
    mark: &str,
    dir: &str,
) -> io::Result<i32> {
    // cp rules (#222): an existing folder, or a path ending in `/`, gets the copy inside it. Any other path is
    // the copy's new name: it unpacks in a temp folder next to it, then moves into place, never replacing anything.
    let path = Path::new(target);
    let inside = target.ends_with('/') || path.is_dir();
    let taken = || {
        io::Error::other(format!(
            "VM path {target} already exists; nothing was copied"
        ))
    };
    if !inside && path.symlink_metadata().is_ok() {
        return Err(taken());
    }
    // `head` stops the archive one byte past the limit, so an oversized pull never fills the Mac's disk. A source
    // like `.` or `dir/..` becomes the folder it names, so the archive always holds one named entry; its name
    // comes back on stderr for "to".
    // macOS tar packs a file at the size it had when tar started and still succeeds, so a file that grows or shrinks
    // meanwhile arrives cut short or padded: its size before and after must match (#1104). tar stores a link as itself,
    // so only a regular file is measured; anything else passes, since a login profile may set errexit.
    // Read-only commands from any sandbox may change "$t" (the Mac helpers' READ_ONLY), so nothing read back from it is
    // trusted: the SHA-256 comes from tar's own stream, and a failure is an `x` in it (never hex), not a file there,
    // also when errexit and pipefail are set. The VM unpacks only bytes with that SHA-256; the size read back only says
    // how many to take.
    let size = "$([ ! -f \"$n\" ] || [ -L \"$n\" ] || wc -c < \"$n\")";
    let pack = format!(
        "p={}; {RESOLVE} t={dir}; (umask 077 && mkdir \"$t\") || exit 1; cd -- \"$(dirname -- \"$p\")\" || {{ rm -rf \"$t\"; exit 1; }}; \
         b={size} || {{ rm -rf \"$t\"; exit 1; }}; \
         h=$( {{ {{ COPYFILE_DISABLE=1 tar --no-xattrs -czf - -- \"$n\" || echo x >&3; }} \
         | head -c {} | tee \"$t/a.tgz\" | {SHA}; }} 3>&1 ) || h=x; s=$(wc -c < \"$t/a.tgz\" | tr -d ' ') || h=x; \
         if [ \"$s\" -gt {MAX} ]; then rm -rf \"$t\"; echo 'The packed files are over the 2 GiB limit' >&2; exit 1; fi; \
         [ \"{size}\" = \"$b\" ] || {{ h=x; \
         echo 'The file changed while it was packed, so nothing was copied; try again when it is complete' >&2; }}; \
         case $h in *[!0-9a-f]*|'') rm -rf \"$t\"; exit 1;; esac; printf '%s\\n' \"$n\" >&2; \
         printf '\\n%s\\n%s %s\\n' {mark} \"$s\" \"$h\"; if [ \"$s\" -le {SMALL} ]; then cat \"$t/a.tgz\"; rm -rf \"$t\"; exit 0; fi; \
         exit {STAGED}",
        quote(source),
        MAX + 1
    );
    let archive = Temp::file("pull")?;
    let packed = run(socket, pack, &[], false, Value::Null).await;
    // A pack its computer no longer holds (`lost`) ended there and may have left this pull's folder, so remove it, as
    // a stop does (#382). An unknown outcome leaves it: the pack may still be writing there.
    if let Err(error) = &packed
        && serde_json::from_str::<Value>(&error.to_string()).is_ok_and(|v| v["state"] == "lost")
    {
        let clean = job(socket, format!("rm -rf {dir}"), &[], false);
        let _ = tokio::time::timeout(Duration::from_secs(10), clean).await;
    }
    let name = match packed? {
        (Some(0), stdout, stderr) => {
            let (head, data) = framed(&stdout, mark)?;
            let Some((data, sha)) = head
                .split_once(' ')
                .and_then(|(size, sha)| Some((data.get(..size.parse().ok()?)?, sha)))
            else {
                return Err(invalid());
            };
            fs::write(&archive.0, data)?;
            verify(&archive.0, sha).await?;
            stderr
        }
        (Some(STAGED), stdout, stderr) => {
            let fetched = match framed(&stdout, mark).map(|(head, _)| head.split_once(' ')) {
                Ok(Some((size, sha))) => fetch(socket, dir, mark, size, sha, &archive.0).await,
                Ok(None) => Err(invalid()),
                Err(error) => Err(error),
            };
            let _ = job(socket, format!("rm -rf {dir}"), &[], false).await;
            fetched?;
            stderr
        }
        (_, _, stderr) => return Err(failed(&stderr)),
    };
    let staging = if inside {
        fs::create_dir_all(path)?;
        None
    } else {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        fs::create_dir_all(parent)?;
        Some(Temp::folder(parent.join(format!(".{}", unique("pull"))))?)
    };
    let unpacked = tokio::process::Command::new("tar")
        .arg("-xzf")
        .arg(&archive.0)
        .arg("-C")
        .arg(staging.as_ref().map_or(path, |dir| &dir.0))
        .status()
        .await?;
    if !unpacked.success() {
        return Err(io::Error::other("Could not unpack the copied files"));
    }
    let to = match &staging {
        None => path.join(last_line(&String::from_utf8_lossy(&name))),
        Some(dir) => {
            let entries = fs::read_dir(&dir.0)?.collect::<io::Result<Vec<_>>>()?;
            let [entry] = &entries[..] else {
                return Err(io::Error::other("Could not unpack the copied files"));
            };
            // Placed so nothing is replaced, even a path made during a slow copy: a folder by renaming it onto a
            // new empty folder, a symlink anew, a file as a hard link, or as an exclusive copy where a disk has no
            // hard links (FAT, SMB).
            let (kind, from) = (entry.file_type()?, entry.path());
            let placed = if kind.is_dir() {
                fs::create_dir(path).and_then(|()| {
                    fs::rename(&from, path).inspect_err(|_| drop(fs::remove_dir(path)))
                })
            } else if kind.is_symlink() {
                std::os::unix::fs::symlink(fs::read_link(&from)?, path)
            } else {
                fs::hard_link(&from, path).or_else(|error| match error.kind() {
                    io::ErrorKind::AlreadyExists => Err(error),
                    _ => copy_new(&from, path),
                })
            };
            match placed {
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Err(taken()),
                placed => placed?,
            }
            path.to_owned()
        }
    };
    println!("{}", json!({"copied":source,"to":to}));
    Ok(0)
}

/// Copies a staged Mac archive into `path` piece by piece, then checks its SHA-256.
async fn fetch(
    socket: &str,
    dir: &str,
    mark: &str,
    size: &str,
    sha: &str,
    path: &Path,
) -> io::Result<()> {
    let size: u64 = size
        .parse()
        .map_err(|_| io::Error::other("invalid Mac archive size"))?;
    if size > MAX {
        return Err(io::Error::other(
            "The packed files are over the 2 GiB limit",
        ));
    }
    let mut file = fs::File::create(path)?;
    let pieces = size.div_ceil(PIECE);
    let command = format!(
        "printf '\\n%s\\n\\n' {mark}; dd if={dir}/a.tgz bs={MIB} count={} skip=$(cat)",
        PIECE / MIB
    );
    for i in 0..pieces {
        let skip = (i * (PIECE / MIB)).to_string();
        let want = PIECE.min(size - i * PIECE);
        let bytes = piece(socket, &command, skip.as_bytes(), Some((mark, want))).await?;
        file.write_all(&bytes)?;
        progress(i, pieces);
    }
    verify(path, sha).await.map(drop)
}

pub(super) async fn push(socket: &str, source: &str, target: &str) -> io::Result<i32> {
    // `.` and `..` name no entry, and `link/` means the folder a link points to, so copy that real folder, as
    // `cp -r . new` and `cp -R link/ new` do.
    let link = source.ends_with('/') && Path::new(source.trim_end_matches('/')).is_symlink();
    let path = match Path::new(source).file_name() {
        Some(_) if !link => PathBuf::from(source),
        _ => fs::canonicalize(source)
            .map_err(|error| io::Error::other(format!("VM path {source}: {error}")))?,
    };
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(io::Error::other("push needs a file or folder path"));
    };
    // tar reads `parent/name`, so `file.txt/` still works.
    if let Err(error) = parent.join(name).symlink_metadata() {
        return Err(io::Error::other(format!("VM path {source}: {error}")));
    }
    let parent = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let archive = Temp::file("push")?;
    let packed = tokio::process::Command::new("tar")
        .arg("-czf")
        .arg(&archive.0)
        .arg("-C")
        .arg(parent)
        .arg("--")
        .arg(name)
        .status()
        .await?;
    let size = fs::metadata(&archive.0).map_or(u64::MAX, |m| m.len());
    if !packed.success() {
        return Err(io::Error::other("Could not pack the files"));
    }
    if size > MAX {
        return Err(io::Error::other(
            "The packed files are over the 2 GiB limit",
        ));
    }
    // cp rules, as in `pull`. The archive unpacks into "$x": the folder itself, or a temp folder next to the new
    // name that a cancel removes, with any staged pieces. `used` refuses a taken name before the unpack and again
    // right before the move, after `mkdir -p` made any `..` real; POSIX `mv` can't refuse to replace, so a
    // microsecond race remains. `place` prints where the copy landed. Kept short for the Ask-first dialog.
    // Older helpers unpack directly into existing folders. Probe a disposable file there for timestamp support (#686).
    let unpack = |pieces: &str| {
        format!(
            "d={}; n={}; p=$(dirname -- \"$d\"); mkdir -p -- \"${}\" || exit 1; used() {{ [ -e \"$d\" ] || [ -L \"$d\" ] && \
             printf '%s already exists; nothing was copied\\n' \"$d\" >&2; }}; if [ -d \"$d\" ]; then x=$d; to=${{d%/}}/$n; \
             else used && exit 1; x=$(mktemp -d \"$p/.cloudroom.XXXXXX\"); trap 'rm -rf \"$x\"{pieces}; exit 1' 1 2 15; to=$d; fi; \
             mtime=; ( [ -n \"$x\" ] && probe=$(mktemp \"$x/.cloudroom.XXXXXX\" 2>/dev/null) || exit 0; \
             trap 'rm -f -- \"$probe\"' EXIT; touch -h -t 200001010000 \"$probe\" 2>/dev/null ) || mtime=-m; ",
            quote(target),
            literal(&name.to_string_lossy()),
            if target.ends_with('/') { 'd' } else { 'p' },
        )
    };
    let place = "s=$?; [ \"$x\" = \"$d\" ] || { [ $s = 0 ] && ! used && mv -- \"$x/$n\" \"$d\" || s=1; rm -rf \"$x\"; }; \
                 [ $s != 0 ] || { printf '%s\\n' \"$to\"; exec >/dev/null; }; ";
    // The Mac helper builds the unpack itself from `copy` and places only this item, so an archive can't add other
    // files there (#222). Older helpers run the command above instead.
    let copy =
        |staged: Option<&str>| json!({"name":name.to_string_lossy(),"to":target,"staged":staged});
    let out = if size <= LIMIT as u64 {
        let input = fs::read(&archive.0)?;
        let unpack = format!("{}tar $mtime -xzf - -C \"$x\"; {place}exit $s", unpack(""));
        match run(socket, unpack, &input, true, copy(None)).await? {
            (Some(0), stdout, _) => stdout,
            (_, _, stderr) => return Err(failed(&stderr)),
        }
    } else {
        let dir = temp_dir(&String::from_utf8_lossy(
            &job(socket, MKTEMP.into(), &[], false).await?,
        ))?;
        let clean = || job(socket, format!("rm -rf {dir}"), &[], false);
        let sha = match stage(socket, &dir, &archive.0, size).await {
            Ok(sha) => sha,
            Err(error) => {
                let _ = clean().await;
                return Err(error);
            }
        };
        // Only the unpack changes the Mac, so Ask first asks once. It removes the staging itself, and an
        // unknown outcome (`?`) leaves it alone, so cleanup never deletes files an unpack is still reading.
        let unpack = format!(
            "{}cat {dir}/* | tar $mtime -xzf - -C \"$x\"; {place}rm -rf {dir}; exit $s",
            unpack(&format!(" {dir}"))
        );
        // Read-only commands from any sandbox may write in /tmp/cloudroom.*, even after `stage` checked it, so the Mac
        // helper reads the pieces itself and unpacks them only if their SHA-256 is still this job's input. Every Core
        // relays the input unchanged (a new `copy` field would fail on a Core older than this room-cli), and older
        // helpers ignore it.
        match run(socket, unpack, sha.as_bytes(), true, copy(Some(&dir))).await? {
            (Some(0), stdout, _) => stdout,
            (_, _, stderr) => {
                let _ = clean().await; // Refused, denied, or stopped before the unpack removed the staging.
                return Err(failed(&stderr));
            }
        }
    };
    let out = String::from_utf8_lossy(&out);
    let to = landed(&out, &name.to_string_lossy());
    let mut printed = json!({"copied":source,"to":to});
    // Like cp, pushing `outputs` again to an existing `.../outputs` lands in `.../outputs/outputs`, so the files
    // one level up keep their old bytes (#1292). Say so, since agents read that as a failed overwrite.
    let folder = Path::new(to).parent().filter(|folder| {
        Path::new(to).file_name() == Some(name)
            && folder.file_name() == Some(name)
            && parent
                .join(name)
                .symlink_metadata()
                .is_ok_and(|m| m.is_dir())
    });
    if let Some(folder) = folder {
        let parent = literal(&format!("{}/", folder.parent().unwrap_or(folder).display()));
        eprintln!(
            "Note: this went inside {}, so files directly in it were not replaced. To replace them, push to its parent folder: {parent}",
            folder.display()
        );
        printed["nested"] = json!(true);
    }
    println!("{printed}");
    Ok(0)
}

/// Stages `path` in a Mac temp folder piece by piece and checks its SHA-256 there, all read-only. Returns that SHA-256.
async fn stage(socket: &str, dir: &str, path: &Path, size: u64) -> io::Result<String> {
    let file = fs::File::open(path)?;
    let pieces = size.div_ceil(PIECE);
    // Each piece lands under a hidden name, then moves into place whole: a late copy of a retried piece
    // can only swap in identical bytes, never half-rewrite one.
    let command = format!(
        "n=$(dd bs=1 count=5 2>/dev/null) && cat > {dir}/.$n.$$ && mv -f {dir}/.$n.$$ {dir}/$n"
    );
    for i in 0..pieces {
        let mut input = format!("{i:05}").into_bytes();
        (&file).take(PIECE).read_to_end(&mut input)?;
        piece(socket, &command, &input, None).await?;
        progress(i, pieces);
    }
    let sha = job(socket, format!("cat {dir}/* | {SHA}"), &[], false).await?;
    verify(path, &String::from_utf8_lossy(&sha)).await
}

/// Runs one Mac command: its exit code, stdout, and stderr. `copy` marks a push's unpack (`Copy` in mod.rs).
async fn run(
    socket: &str,
    command: String,
    stdin: &[u8],
    write: bool,
    copy: Value,
) -> io::Result<(Option<i32>, Vec<u8>, Vec<u8>)> {
    let mut body = json!({"command":command,"stdin":hex(stdin),"write":write});
    let unpack = !copy.is_null();
    if unpack {
        body["copy"] = copy;
    }
    let value = send_job(socket, body).await?;
    // A copy's piece can be the first command after the Mac changed, so it says where it ran as `mac run` does (#4425).
    if let Some(mac) = value["mac"].as_str() {
        // Never fails the copy: a closed stderr must not stop a pull before it saves its archive.
        let _ = writeln!(io::stderr(), "Ran on the Mac \"{mac}\".");
    }
    if let Some(id) = value["job"].as_str().filter(|_| value["state"] == "done") {
        let _ = request(socket, "DELETE", &format!("/jobs/{id}"), None).await;
    }
    // Only a push's unpack may still land after a disconnect, and `mac result` shows where. Any other copy job's
    // output is copy data or nothing, which `mac result` can't use (#1936), so `rerun` advises.
    if value["state"] == "unknown" && !unpack {
        return Err(io::Error::new(
            io::ErrorKind::ConnectionAborted,
            "The Mac disconnected during this copy",
        ));
    }
    finished(value)
}

/// Runs one Mac command and returns its stdout, or an error with its stderr.
async fn job(socket: &str, command: String, stdin: &[u8], write: bool) -> io::Result<Vec<u8>> {
    match run(socket, command, stdin, write, Value::Null).await? {
        (Some(0), stdout, _) => Ok(stdout),
        (_, _, stderr) => Err(failed(&stderr)),
    }
}

/// A Mac command's error output as an error, without its final newline.
fn failed(stderr: &[u8]) -> io::Error {
    io::Error::other(String::from_utf8_lossy(stderr).trim_end().to_owned())
}

/// One piece, tried up to three times. A piece only reads or overwrites its own bytes, so repeating it is safe.
/// A pulled piece must bring `want` bytes after its `mark`; a pushed piece's output is ignored.
async fn piece(
    socket: &str,
    command: &str,
    stdin: &[u8],
    want: Option<(&str, u64)>,
) -> io::Result<Vec<u8>> {
    let mut tries = 1;
    loop {
        let error = match (job(socket, command.to_owned(), stdin, false).await, want) {
            (Ok(bytes), Some((mark, want))) => match framed(&bytes, mark) {
                Ok(("", data)) if data.len() as u64 >= want => {
                    return Ok(data[..want as usize].to_vec());
                }
                Ok((_, data)) => io::Error::other(format!(
                    "a piece arrived with {} of {want} bytes",
                    data.len()
                )),
                Err(error) => error,
            },
            (Ok(bytes), None) => return Ok(bytes),
            (Err(error), _) => error,
        };
        if tries == TRIES {
            return Err(error);
        }
        eprintln!("Retrying a piece: {error}");
        tries += 1;
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

fn progress(i: u64, pieces: u64) {
    if i % 8 == 7 || i + 1 == pieces {
        eprintln!("Copied {} of {pieces} pieces", i + 1);
    }
}

/// The last line a Mac command printed: a chatty login shell may print before it.
fn last_line(text: &str) -> &str {
    text.trim().lines().last().unwrap_or_default()
}

/// Where a push landed, for display only: the one line naming the pushed item at its place, since a login shell's
/// logout or exit trap can print after it, like `clear`'s terminal codes (#2614). Otherwise the last line, as before.
fn landed<'a>(out: &'a str, name: &str) -> &'a str {
    let mut named = out.lines().filter(|line| {
        line.strip_suffix(name)
            .is_some_and(|rest| rest.ends_with(['/', '\\']))
    });
    match (named.next(), named.next()) {
        (Some(line), None) => line,
        _ => last_line(out),
    }
}

/// After the first line that is exactly `mark`: the next line, then the bytes after it.
fn framed<'a>(stdout: &'a [u8], mark: &str) -> io::Result<(&'a str, &'a [u8])> {
    let head = format!("{mark}\n");
    let start = (0..stdout.len())
        .find(|&i| (i == 0 || stdout[i - 1] == b'\n') && stdout[i..].starts_with(head.as_bytes()))
        .ok_or_else(invalid)?;
    let rest = &stdout[start + head.len()..];
    let end = rest.iter().position(|&b| b == b'\n').ok_or_else(invalid)?;
    let line = std::str::from_utf8(&rest[..end]).map_err(|_| invalid())?;
    Ok((line, &rest[end + 1..]))
}

/// A pull job's output (#1936): its mark line, then the archive's size and SHA-256 (and the gzip archive unless it is
/// staged), an older room-cli's size and gzip archive, or an empty line and a binary piece. Text that only names a mark,
/// like `ls /tmp`, is no pull.
pub(super) fn archive(stdout: &[u8]) -> bool {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    // One UTF-8 pass answers every empty header's binary-piece check without rescanning its suffix.
    let mut last_invalid = None;
    let mut offset = 0;
    for chunk in stdout.utf8_chunks() {
        let valid = chunk.valid().len();
        if !chunk.invalid().is_empty() {
            last_invalid = Some(offset + valid);
        }
        offset += valid + chunk.invalid().len();
    }
    let mut seen = std::collections::HashSet::new();
    let marks = stdout
        .split(|&b| b == b'\n')
        .scan(0usize, |offset, line| {
            let start = *offset;
            *offset += line.len() + 1;
            Some((start, line))
        })
        .filter(|(_, line)| line.starts_with(MARK.as_bytes()));
    marks
        .filter_map(|(start, line)| std::str::from_utf8(line).ok().map(|mark| (start, mark)))
        // A duplicate mark always names its first frame, as it did when framed searched from the start.
        .filter(|(_, mark)| seen.insert(*mark))
        // Start at the mark itself instead of rescanning all prior output for every mark.
        .any(|(start, mark)| match framed(&stdout[start..], mark) {
            Ok(("", data)) => {
                last_invalid.is_some_and(|invalid| stdout.len() - data.len() <= invalid)
            }
            Ok((head, data)) => match head.split_once(' ') {
                Some((size, sha)) => {
                    digits(size) && sha.len() == 64 && sha.bytes().all(|b| b.is_ascii_hexdigit())
                }
                None => digits(head) && data.starts_with(b"\x1f\x8b"),
            },
            Err(_) => false,
        })
}

fn invalid() -> io::Error {
    io::Error::other("invalid Mac archive")
}

/// The Mac temp folder from `MKTEMP`, checked before any `rm -rf`, so cleanup never removes anything else.
fn temp_dir(text: &str) -> io::Result<String> {
    let dir = last_line(text);
    match dir.strip_prefix("/tmp/cloudroom.") {
        Some(name) if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric()) => {
            Ok(dir.to_owned())
        }
        _ => Err(io::Error::other("The Mac temp folder is unavailable")),
    }
}

/// The local file's SHA-256 in lowercase hex, or an error unless it matches the Mac's.
async fn verify(path: &Path, mac: &str) -> io::Result<String> {
    let out = tokio::process::Command::new("sha256sum")
        .arg(path)
        .output()
        .await?;
    let local = String::from_utf8_lossy(&out.stdout);
    if let Some(sha) = local
        .get(..64)
        .filter(|sha| out.status.success() && *sha == last_line(mac))
    {
        return Ok(sha.to_owned());
    }
    Err(io::Error::other(
        "The copy was damaged on the way (SHA-256 mismatch); try again",
    ))
}

/// Copies a file to a new path, never replacing one, and keeps its permissions.
fn copy_new(from: &Path, to: &Path) -> io::Result<()> {
    let mut source = fs::File::open(from)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(to)?;
    let copied = io::copy(&mut source, &mut file)
        .and_then(|_| file.set_permissions(source.metadata()?.permissions()));
    copied.inspect_err(|_| drop(fs::remove_file(to)))
}

/// A random temp name, so neither a parallel copy nor a stale one from a killed run can take or block it.
fn unique(kind: &str) -> String {
    let random = RandomState::new().hash_one(std::process::id());
    format!("cloudroom-{kind}-{random:016x}")
}

/// A local temp archive or folder that this copy created (`true` marks a folder), removed when dropped.
struct Temp(PathBuf, bool);
impl Temp {
    fn file(kind: &str) -> io::Result<Self> {
        let path = std::env::temp_dir().join(format!("{}.tgz", unique(kind)));
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?;
        Ok(Self(path, false))
    }
    fn folder(path: PathBuf) -> io::Result<Self> {
        fs::create_dir(&path)?;
        Ok(Self(path, true))
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = match self.1 {
            true => fs::remove_dir_all(&self.0),
            false => fs::remove_file(&self.0),
        };
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn archive_handles_many_distinct_marks_quickly() {
        let output = (0..10_000)
            .map(|i| format!("cloudroom-copy-{i:016x}\ninvalid\n"))
            .collect::<String>();
        let start = std::time::Instant::now();
        assert!(!super::archive(output.as_bytes()));
        assert!(
            start.elapsed() < std::time::Duration::from_secs(1),
            "400 KB of marker-heavy output took {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn archive_checks_binary_suffixes_quickly() {
        let output = (0..50_000)
            .map(|i| format!("cloudroom-copy-{i:016x}\n\n"))
            .collect::<String>();
        let start = std::time::Instant::now();
        assert!(!super::archive(output.as_bytes()));
        assert!(
            start.elapsed() < std::time::Duration::from_secs(1),
            "1.55 MB of blank archive headers took {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn archive_uses_the_first_frame_for_duplicate_marks() {
        assert!(!super::archive(
            b"cloudroom-copy-a\ninvalid\ncloudroom-copy-a\n2\n\x1f\x8b"
        ));
    }

    #[test]
    fn framed_skips_login_shell_text_and_forged_marks() {
        let mark = "cloudroom-copy-00ff";
        for (stdout, want) in [
            (
                &b"cloudroom-copy-00ff\n5\ngzip!bye"[..],
                Some(("5", &b"gzip!bye"[..])),
            ),
            (
                b"Welcome!\r\ncloudroom-copy-00ff\n9 abc\n",
                Some(("9 abc", &b""[..])),
            ),
            // A banner with another copy's mark, or this mark mid-line, is never trusted (#1012).
            (
                b"cloudroom-copy-0000\n1 x\nx cloudroom-copy-00ff\n2 y\n",
                None,
            ),
            (b"cloudroom-copy-00ffX\n1\nz", None),
            // An unterminated banner: every mark is printed after a newline.
            (
                b"Welcome\ncloudroom-copy-00ff\n2\nok",
                Some(("2", &b"ok"[..])),
            ),
            (b"Welcomecloudroom-copy-00ff\n2\nok", None),
            // Bad metadata fails, and a staged pull still removes its Mac folder.
            (b"cloudroom-copy-00ff\n\xff 1\n", None),
            (b"no mark", None),
        ] {
            assert_eq!(super::framed(stdout, mark).ok(), want);
        }
    }

    /// #382: a pack its computer no longer holds ends `lost`, and its pull removes only its own folder there, with the
    /// same error. An unknown outcome leaves it: the pack may still be writing there.
    #[tokio::test]
    async fn a_lost_pack_removes_only_its_own_folder() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let socket = std::env::temp_dir().join(format!("pack-{}.sock", std::process::id()));
        let (path, dir) = (socket.to_str().unwrap(), "/tmp/cloudroom-copy-00ff");
        for state in ["lost", "unknown"] {
            let _ = std::fs::remove_file(&socket);
            let listener = tokio::net::UnixListener::bind(&socket).unwrap();
            let (sent, commands) = std::sync::mpsc::channel();
            // A Core whose every job, the cleanup too, ends as `state`.
            let core = tokio::spawn(async move {
                loop {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let (mut seen, mut chunk) = (Vec::new(), [0; 4096]);
                    let job: serde_json::Value = loop {
                        let n = stream.read(&mut chunk).await.unwrap();
                        seen.extend_from_slice(&chunk[..n]);
                        let at = seen.windows(4).position(|w| w == b"\r\n\r\n");
                        if let Some(job) =
                            at.and_then(|at| serde_json::from_slice(&seen[at + 4..]).ok())
                        {
                            break job;
                        }
                    };
                    sent.send(job["command"].as_str().unwrap().to_owned())
                        .unwrap();
                    let reply =
                        serde_json::json!({"job": "1-1", "state": state, "message": "gone"});
                    let _ = (stream
                        .write_all(format!("HTTP/1.1 200 OK\r\n\r\n{reply}").as_bytes()))
                    .await;
                }
            });
            let error =
                super::copy_in(path, "~/x", "/nonexistent/x", "cloudroom-copy-00ff", dir).await;
            core.abort();
            let commands: Vec<String> = commands.try_iter().collect();
            assert!(commands[0].contains(&format!("t={dir};")), "{commands:?}");
            let cleaned = [format!("rm -rf {dir}")];
            assert_eq!(commands[1..], cleaned[..usize::from(state == "lost")]);
            let error = error.unwrap_err();
            match state {
                "lost" => assert!(error.to_string().contains(r#""message":"gone""#), "{error}"),
                _ => assert_eq!(error.kind(), std::io::ErrorKind::ConnectionAborted),
            }
        }
        let _ = std::fs::remove_file(&socket);
    }

    #[test]
    fn push_destination_skips_logout_output() {
        // Git Bash with `clear` in ~/.bash_logout, as captured on Windows (#2614), and other login-shell text.
        for (out, want) in [
            (
                "/c/Users/u/dest/a.txt\n\x1b[H\x1b[2J\x1b[3J",
                "/c/Users/u/dest/a.txt",
            ),
            ("Hi\n/Users/u/a.txt\n/Users/u\n", "/Users/u/a.txt"),
            // A new name, or two lines naming the item: the last line, as before.
            ("/c/Users/u/new.txt\n\x1bc", "\x1bc"),
            ("/x/a.txt\n/y/a.txt\n\x1bc", "\x1bc"),
        ] {
            assert_eq!(super::landed(out, "a.txt"), want);
        }
    }
}
