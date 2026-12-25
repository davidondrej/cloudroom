use flate2::{Compression, Crc, read::GzDecoder, write::GzEncoder};
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, BufReader, Read, Write},
    os::unix::fs::{DirBuilderExt, FileExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
};

/// Append-only durable records. External acknowledgement is separate from local acceptance.
/// A single service owns this directory; incomplete temporary writes are never replayed.
pub struct Journal {
    directory: PathBuf,
    next: u64,
    saved: u64,
    /// The last record of the batch being uploaded. Saved before sending, so a restart resends the exact same batch.
    uploading: Option<u64>,
    writable: bool,
    /// Until `started`, a write refused for space may also delete the replay snapshot (`append`).
    starting: bool,
    /// Whether new appends use framed `.wal` segments instead of one file per record.
    write_wal: bool,
    /// Uncompacted `.wal` segments indexed by first sequence ID (always complete from startup).
    wals: BTreeMap<u64, WalSegment>,
    active_wal: Option<u64>,
    /// The last segment read, so a replay or page of old records decompresses each segment once.
    segment: Option<Segment>,
    _lock: File,
}

const SNAPSHOT: &str = "snapshot.json";
/// Saved records are folded into gzip segments (`compact`). One file per record took ~4.6 KiB of disk each: 3.5 GiB
/// on a busy sandbox (#280). A segment is ~16x smaller and still a full local copy. Each covers an aligned run of at
/// most SEGMENT records and SEGMENT_BYTES of them: all a read ever decompresses. A bigger record stays a file.
pub(super) const SEGMENT: u64 = 1024;
const SEGMENT_BYTES: u64 = 8 << 20;

/// Writes new journal records into framed append-only `.wal` segments instead of one file per record.
/// Off by default for one release so a rollback to older Core never hits unreadable `.wal` files;
/// set `CLOUDROOM_JOURNAL_WAL=1` for canary sandboxes, then flip to `true` once the fleet reads `.wal`.
const WRITE_WAL: bool = false;
const WAL_MAGIC: [u8; 4] = *b"CRW1";
/// `[magic:4, seq:8, len:4, hdr_crc:4, payload_crc:4]`.
const WAL_HEADER: usize = 24;
const MAX_WAL_RECORD: usize = 64 << 20;

/// A decompressed segment: line `i` is record `first + i` and ends at `ends[i]`.
struct Segment {
    first: u64,
    text: Vec<u8>,
    ends: Vec<usize>,
}

/// An uncompacted framed `.wal` segment: `entries[i]` holds `(payload_offset, len, crc32)` for record `first + i`.
struct WalSegment {
    first: u64,
    /// Open only while this segment is the active writer; dropped on rotation so WALs never hit EMFILE.
    file: Option<Arc<File>>,
    entries: Vec<(u64, u32, u32)>,
    len: u64,
}

/// In-memory pointer to one WAL frame (optional open fd so saved WALs never hold unbounded fds).
struct WalRef {
    first: u64,
    file: Option<Arc<File>>,
    offset: u64,
    len: u32,
    crc: u32,
}

/// Caller-owned decompressed segment cache for off-lock reads (`RecordSource::read_cached`).
#[derive(Default)]
pub(super) struct SegmentCache(Option<Segment>);

fn read_from_segment(
    directory: &Path,
    id: u64,
    cache: &mut Option<Segment>,
) -> io::Result<Vec<u8>> {
    let cached = |s: &Segment| (s.first..s.first + s.ends.len() as u64).contains(&id);
    if !cache.as_ref().is_some_and(cached) {
        *cache = None;
        let (first, last) = segment_of(directory, id)
            .ok_or_else(|| io::Error::other("record missing from journal"))?;
        *cache = Some(read_segment(directory, first, last)?);
    }
    let segment = cache.as_ref().unwrap();
    let line = (id - segment.first) as usize;
    let start = line.checked_sub(1).map_or(0, |i| segment.ends[i] + 1);
    Ok(segment.text[start..segment.ends[line]].to_vec())
}

/// Handle for reading an already-written record without holding `Journal`.
pub(super) enum RecordSource {
    File {
        directory: PathBuf,
        id: u64,
    },
    Wal {
        directory: PathBuf,
        file: Option<Arc<File>>,
        path: PathBuf,
        offset: u64,
        len: u32,
        id: u64,
        crc: u32,
    },
}

impl RecordSource {
    fn wal(directory: &Path, id: u64, entry: WalRef) -> Self {
        Self::Wal {
            directory: directory.to_owned(),
            file: entry.file,
            path: directory.join(wal_name(entry.first)),
            offset: entry.offset,
            len: entry.len,
            id,
            crc: entry.crc,
        }
    }

    pub(super) fn read_cached(&self, cache: &mut SegmentCache) -> io::Result<Vec<u8>> {
        let (directory, id) = match self {
            Self::File { directory, id } => (directory.as_path(), *id),
            Self::Wal {
                directory,
                file: Some(file),
                offset,
                len,
                id,
                crc,
                ..
            } => match read_wal_payload(file, *offset, *len, *id, *crc) {
                Ok(bytes) => return Ok(bytes),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (directory.as_path(), *id),
                Err(e) => return Err(e),
            },
            Self::Wal {
                directory,
                file: None,
                path,
                offset,
                len,
                id,
                crc,
            } => match File::open(path) {
                Ok(file) => return read_wal_payload(&file, *offset, *len, *id, *crc),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (directory.as_path(), *id),
                Err(e) => return Err(e),
            },
        };
        match fs::read(directory.join(record_name(id))) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                read_from_segment(directory, id, &mut cache.0)
            }
            read => read,
        }
    }
}

fn wal_enabled() -> bool {
    match std::env::var("CLOUDROOM_JOURNAL_WAL").as_deref() {
        Ok("1" | "true") => true,
        Ok("0" | "false") => false,
        _ => WRITE_WAL,
    }
}

fn record_name(id: u64) -> String {
    format!("{id:020}.record")
}

fn wal_name(first: u64) -> String {
    format!("{first:020}.wal")
}

fn segment_name(first: u64, last: u64) -> String {
    format!("{first:020}-{last:020}.jsonl.gz")
}

fn header_crc(prefix: &[u8]) -> u32 {
    let mut crc = Crc::new();
    crc.update(prefix);
    crc.sum()
}

fn frame_crc(seq: u64, len: u32, payload: &[u8]) -> u32 {
    let mut crc = Crc::new();
    crc.update(&seq.to_le_bytes());
    crc.update(&len.to_le_bytes());
    crc.update(payload);
    crc.sum()
}

fn framed_len(record: &[u8]) -> u64 {
    WAL_HEADER as u64 + record.len() as u64
}

fn encode_frame(out: &mut Vec<u8>, seq: u64, payload: &[u8]) -> io::Result<(u32, u32)> {
    let len = u32::try_from(payload.len())
        .ok()
        .filter(|&n| (n as usize) <= MAX_WAL_RECORD)
        .ok_or_else(|| io::Error::other("journal record exceeds WAL limit"))?;
    let mut prefix = [0u8; 16];
    prefix[..4].copy_from_slice(&WAL_MAGIC);
    prefix[4..12].copy_from_slice(&seq.to_le_bytes());
    prefix[12..16].copy_from_slice(&len.to_le_bytes());
    let hdr_crc = header_crc(&prefix);
    let crc = frame_crc(seq, len, payload);
    out.extend_from_slice(&prefix);
    out.extend_from_slice(&hdr_crc.to_le_bytes());
    out.extend_from_slice(&crc.to_le_bytes());
    out.extend_from_slice(payload);
    Ok((len, crc))
}

fn wal_lookup(wals: &BTreeMap<u64, WalSegment>, id: u64) -> Option<WalRef> {
    let (&first, seg) = wals.range(..=id).next_back()?;
    let &(offset, len, crc) = seg.entries.get((id - first) as usize)?;
    Some(WalRef {
        first,
        file: seg.file.clone(),
        offset,
        len,
        crc,
    })
}

fn read_wal_payload(file: &File, offset: u64, len: u32, id: u64, crc: u32) -> io::Result<Vec<u8>> {
    let mut buf = vec![0u8; len as usize];
    file.read_exact_at(&mut buf, offset)?;
    if frame_crc(id, len, &buf) != crc {
        return Err(io::Error::other("corrupt journal wal record"));
    }
    Ok(buf)
}

fn write_wal_bytes(file: &File, buf: &[u8], offset: u64) -> io::Result<()> {
    #[cfg(test)]
    if tests::PARTIAL_FULL_WRITES.replace(tests::PARTIAL_FULL_WRITES.get().saturating_sub(1)) > 0 {
        let half = (buf.len() / 2).max(1).min(buf.len());
        file.write_all_at(&buf[..half], offset)?;
        return Err(io::ErrorKind::StorageFull.into());
    }
    file.write_all_at(buf, offset)
}

fn sync_wal_data(file: &File) -> io::Result<()> {
    #[cfg(test)]
    if tests::FAILED_DATA_SYNCS.replace(tests::FAILED_DATA_SYNCS.get().saturating_sub(1)) > 0 {
        return Err(io::Error::other("injected wal fdatasync failure"));
    }
    file.sync_data()
}

fn parse_canonical_id(path: &Path, expected: fn(u64) -> String) -> io::Result<u64> {
    let id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&id| id > 0)
        .ok_or_else(|| io::Error::other("invalid journal filename"))?;
    if path.file_name().and_then(|s| s.to_str()) != Some(&expected(id)) {
        return Err(io::Error::other("noncanonical journal filename"));
    }
    Ok(id)
}

/// Scans a `.wal` file, validating every frame's header CRC, sequence, bounds, and payload CRC32.
/// Only an incomplete or zero-filled trailing frame at EOF of the active tail file (above `min_keep`) is truncated;
/// any complete frame with a bad checksum, header-CRC failure, mid-file corruption, non-tail error, or truncation below
/// `min_keep` fails closed.
fn open_wal_segment(
    path: &Path,
    first: u64,
    is_tail: bool,
    min_keep: u64,
) -> io::Result<Option<WalSegment>> {
    let file = OpenOptions::new().read(true).write(is_tail).open(path)?;
    let file_len = file.metadata()?.len();
    if file_len == 0 && !is_tail {
        return Err(io::Error::other("empty journal wal segment"));
    }
    let mut reader = BufReader::new(&file);
    let mut entries = Vec::new();
    let mut offset = 0u64;
    let mut truncated = file_len == 0;
    while offset < file_len {
        let rem = file_len - offset;
        if rem < WAL_HEADER as u64 {
            if is_tail {
                truncated = true;
                break;
            }
            return Err(io::Error::other("truncated journal wal header"));
        }
        let mut hdr = [0u8; WAL_HEADER];
        reader.read_exact(&mut hdr)?;
        if hdr[..4] != WAL_MAGIC {
            // An ext4 crash after block allocation can leave trailing NUL bytes at EOF of the active tail.
            if is_tail
                && hdr.iter().all(|&b| b == 0)
                && all_zero(&mut reader, rem - WAL_HEADER as u64)?
            {
                truncated = true;
                break;
            }
            return Err(io::Error::other("corrupt journal wal header"));
        }
        let hdr_crc = u32::from_le_bytes(hdr[16..20].try_into().unwrap());
        if header_crc(&hdr[..16]) != hdr_crc {
            return Err(io::Error::other("corrupt journal wal header checksum"));
        }
        let seq = u64::from_le_bytes(hdr[4..12].try_into().unwrap());
        let len = u32::from_le_bytes(hdr[12..16].try_into().unwrap());
        let crc = u32::from_le_bytes(hdr[20..24].try_into().unwrap());
        if first.checked_add(entries.len() as u64) != Some(seq) || (len as usize) > MAX_WAL_RECORD {
            return Err(io::Error::other("corrupt journal wal frame metadata"));
        }
        let payload_offset = offset + WAL_HEADER as u64;
        let frame_end = payload_offset
            .checked_add(u64::from(len))
            .ok_or_else(|| io::Error::other("journal wal offset overflow"))?;
        if frame_end > file_len {
            if is_tail {
                truncated = true;
                break;
            }
            return Err(io::Error::other("truncated journal wal payload"));
        }
        let mut payload = vec![0u8; len as usize];
        reader.read_exact(&mut payload)?;
        if frame_crc(seq, len, &payload) != crc {
            return Err(io::Error::other("corrupt journal wal checksum"));
        }
        entries.push((payload_offset, len, crc));
        offset = frame_end;
    }
    drop(reader);
    if truncated {
        let last_valid = first.saturating_sub(1) + entries.len() as u64;
        if last_valid < min_keep {
            return Err(io::Error::other(
                "corrupt or truncated journal wal below saved cursor",
            ));
        }
        if entries.is_empty() {
            drop(file);
            fs::remove_file(path)?;
            if let Some(dir) = path.parent() {
                sync_directory(dir)?;
            }
            return Ok(None);
        }
        file.set_len(offset)?;
        sync_wal_data(&file)?;
    }
    Ok(Some(WalSegment {
        first,
        file: Some(Arc::new(file)),
        entries,
        len: offset,
    }))
}

fn has_wal_files(directory: &Path) -> io::Result<bool> {
    for entry in fs::read_dir(directory)? {
        if entry?.file_name().as_encoded_bytes().ends_with(b".wal") {
            return Ok(true);
        }
    }
    Ok(false)
}

fn all_zero(reader: &mut impl Read, mut remaining: u64) -> io::Result<bool> {
    let mut buf = [0u8; 4096];
    while remaining > 0 {
        let take = remaining.min(buf.len() as u64) as usize;
        reader.read_exact(&mut buf[..take])?;
        if buf[..take].iter().any(|&b| b != 0) {
            return Ok(false);
        }
        remaining -= take as u64;
    }
    Ok(true)
}

/// The segment holding record `id`. Runs are aligned powers of two, so this tries at most 11 names, never a listing.
fn segment_of(directory: &Path, id: u64) -> Option<(u64, u64)> {
    let mut size = SEGMENT;
    loop {
        let first = (id - 1) / size * size + 1;
        if directory
            .join(segment_name(first, first + size - 1))
            .is_file()
        {
            return Some((first, first + size - 1));
        }
        if size == 1 {
            return None;
        }
        size /= 2;
    }
}

/// Decompresses a segment, never more than SEGMENT_BYTES, and checks it holds exactly its records.
fn read_segment(directory: &Path, first: u64, last: u64) -> io::Result<Segment> {
    let mut text = Vec::new();
    GzDecoder::new(File::open(directory.join(segment_name(first, last)))?)
        .take(SEGMENT_BYTES + 1)
        .read_to_end(&mut text)?;
    let count = (last - first + 1) as usize;
    let ends: Vec<usize> = (text.iter().enumerate())
        .filter_map(|(i, b)| (*b == b'\n').then_some(i))
        .take(count + 1)
        .collect();
    if text.len() as u64 > SEGMENT_BYTES || ends.len() != count || text.last() != Some(&b'\n') {
        return Err(io::Error::other("damaged or oversized journal segment"));
    }
    Ok(Segment { first, text, ends })
}

/// Makes renames in the directory durable.
fn sync_directory(directory: &Path) -> io::Result<()> {
    #[cfg(test)]
    if tests::FAILED_SYNCS.replace(tests::FAILED_SYNCS.get().saturating_sub(1)) > 0 {
        return Err(io::Error::other("injected directory sync failure"));
    }
    File::open(directory)?.sync_all()
}

impl Journal {
    pub fn open(directory: &Path) -> io::Result<Self> {
        Self::open_from(directory, || 0)
    }

    /// `known` is the last record a replay snapshot covers. Listing every record of a large journal is slow,
    /// so a present `known` record skips the listing and only the records after it are counted.
    /// `known` runs only once the lock is held: a waiting Core reads no snapshot, and never one older than its lock (#1968).
    pub fn open_from(directory: &Path, known: impl FnOnce() -> u64) -> io::Result<Self> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(directory.join("lock"))?;
        // Its own kind: a restart's new Core waits while the old one still exits (#1968).
        // Tests run in parallel and fork children, which hold a copy of a just-dropped lock until they exec.
        #[cfg(test)]
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        #[cfg(test)]
        while matches!(lock.try_lock(), Err(fs::TryLockError::WouldBlock))
            && std::time::Instant::now() < deadline
        {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        lock.try_lock().map_err(|error| match error {
            fs::TryLockError::WouldBlock => {
                io::Error::new(io::ErrorKind::WouldBlock, "state directory already in use")
            }
            fs::TryLockError::Error(error) => error,
        })?;
        let known = known();
        let saved = match fs::read_to_string(directory.join("saved")) {
            Ok(value) => value
                .parse::<u64>()
                .map_err(|_| io::Error::other("invalid saved cursor"))?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => 0,
            Err(e) => return Err(e),
        };
        let uploading_raw = fs::read_to_string(directory.join("uploading"))
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|end| *end > saved);
        let min_keep = uploading_raw.unwrap_or(saved);
        // A record file at or before the segments' end is one an interrupted `compact` left behind.
        let compacted = Self::compacted(directory);
        let (last, wals, active_wal) = if known > compacted
            && directory.join(record_name(known)).is_file()
            && !has_wal_files(directory)?
        {
            let mut last = known;
            while directory.join(record_name(last + 1)).is_file() {
                last += 1;
            }
            (last, BTreeMap::new(), None)
        } else {
            Self::scan_uncompacted(directory, compacted, min_keep)?
        };
        if saved > last {
            return Err(io::Error::other("saved cursor exceeds journal"));
        }
        let uploading = uploading_raw.filter(|end| *end <= last);
        Ok(Self {
            directory: directory.into(),
            next: last + 1,
            saved,
            uploading,
            writable: true,
            starting: true,
            write_wal: wal_enabled(),
            wals,
            active_wal,
            segment: None,
            _lock: lock,
        })
    }

    /// Overrides WAL writes on this handle (used by tests and benchmarks without mutating process env).
    pub fn set_wal(&mut self, enabled: bool) {
        self.write_wal = enabled;
        if !enabled {
            self.set_active_wal(None);
        }
    }

    /// Scans all uncompacted `.record` and `.wal` files, checks contiguous IDs without gaps or duplicates,
    /// and truncates any incomplete or zero-filled EOF frame on the active tail `.wal` above `min_keep`.
    fn scan_uncompacted(
        directory: &Path,
        compacted: u64,
        min_keep: u64,
    ) -> io::Result<(u64, BTreeMap<u64, WalSegment>, Option<u64>)> {
        let mut record_ids = Vec::new();
        let mut wal_files = Vec::new();
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            match path.extension().and_then(|e| e.to_str()) {
                Some("record") => {
                    let id = parse_canonical_id(&path, record_name)?;
                    // Files an interrupted `compact` left behind duplicate its segment.
                    if id > compacted {
                        record_ids.push(id);
                    }
                }
                Some("wal") => {
                    let first = parse_canonical_id(&path, wal_name)?;
                    wal_files.push((first, path));
                }
                _ => {}
            }
        }
        record_ids.sort_unstable();
        wal_files.sort_unstable_by_key(|(first, _)| *first);
        let max_record = record_ids.last().copied().unwrap_or(0);
        let mut ids = record_ids;
        let mut wals = BTreeMap::new();
        let mut active_wal = None;
        for (idx, (first, path)) in wal_files.iter().enumerate() {
            let is_tail = idx + 1 == wal_files.len() && max_record < *first && *first > compacted;
            if is_tail {
                ids.sort_unstable();
                if ids.iter().copied().ne(compacted + 1..*first) {
                    return Err(io::Error::other("journal has missing or duplicate records"));
                }
            }
            let Some(mut seg) = open_wal_segment(path, *first, is_tail, min_keep)? else {
                continue;
            };
            let seg_last = seg
                .first
                .checked_add(seg.entries.len() as u64 - 1)
                .ok_or_else(|| io::Error::other("corrupt journal wal frame metadata"))?;
            if seg_last <= compacted {
                continue;
            }
            for id in seg.first.max(compacted + 1)..=seg_last {
                ids.push(id);
            }
            if is_tail {
                active_wal = Some(seg.first);
            } else {
                seg.file = None;
            }
            wals.insert(seg.first, seg);
        }
        ids.sort_unstable();
        if ids
            .iter()
            .copied()
            .ne(compacted + 1..=compacted + ids.len() as u64)
        {
            return Err(io::Error::other("journal has missing or duplicate records"));
        }
        let last = compacted + ids.len() as u64;
        if let Some(first) = active_wal
            && wals.get(&first).is_none_or(|s| {
                let seg_last = s.first + s.entries.len() as u64 - 1;
                seg_last != last || seg_last.is_multiple_of(SEGMENT) || s.len >= SEGMENT_BYTES
            })
        {
            if let Some(seg) = wals.get_mut(&first) {
                seg.file = None;
            }
            active_wal = None;
        }
        Ok((last, wals, active_wal))
    }

    /// The last record of the segments that run from record 1, with the records too big for one between them.
    pub fn compacted(directory: &Path) -> u64 {
        let mut last = 0;
        loop {
            if let Some((_, end)) = segment_of(directory, last + 1) {
                last = end;
            } else if fs::metadata(directory.join(record_name(last + 1)))
                .is_ok_and(|m| m.len() >= SEGMENT_BYTES)
            {
                last += 1;
            } else {
                return last;
            }
        }
    }

    /// Folds whole blocks of SEGMENT saved records into segments, from block `next` on. Only saved ones: uploads read
    /// unsaved records directly. `None` starts at the segments' last block, which deletes files an interrupted run
    /// left there. Without other writers, so it never holds the journal. At most 64 blocks a call (~3 s), so a large
    /// backlog doesn't hold up uploads for long. A failure leaves `next` at the block to retry.
    pub fn compact(directory: &Path, next: &mut Option<u64>, saved: u64) -> io::Result<()> {
        let block =
            next.get_or_insert_with(|| Self::compacted(directory).saturating_sub(1) / SEGMENT);
        if (*block + 1) * SEGMENT > saved {
            return Ok(());
        }
        let mut wals = Vec::new();
        for entry in fs::read_dir(directory)? {
            let path = entry?.path();
            if path.extension().is_some_and(|e| e == "wal") {
                wals.push((parse_canonical_id(&path, wal_name)?, path));
            }
        }
        for _ in 0..64 {
            if (*block + 1) * SEGMENT > saved {
                break;
            }
            Self::fold_block(
                directory,
                &wals,
                *block * SEGMENT + 1,
                (*block + 1) * SEGMENT,
            )?;
            *block += 1;
        }
        Ok(())
    }

    /// Writes records `first..=last` as one or more power-of-two `.jsonl.gz` segments (splitting while over
    /// SEGMENT_BYTES), syncs the directory once, then deletes the folded `.record` and `.wal` files.
    fn fold_block(
        directory: &Path,
        wals: &[(u64, PathBuf)],
        first: u64,
        last: u64,
    ) -> io::Result<()> {
        let mut block_wals = BTreeMap::new();
        let mut wal_paths = Vec::new();
        for (start, path) in wals {
            if (first..=last).contains(start) {
                if let Some(seg) = open_wal_segment(path, *start, false, 0)? {
                    block_wals.insert(seg.first, seg);
                }
                wal_paths.push(path);
            }
        }
        let mut kept = Vec::new();
        Self::write_segments(directory, &block_wals, first, last, &mut kept)?;
        sync_directory(directory)?;
        for id in first..=last {
            if kept.contains(&id) {
                continue;
            }
            match fs::remove_file(directory.join(record_name(id))) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        for path in wal_paths {
            match fs::remove_file(path) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
                _ => {}
            }
        }
        Ok(())
    }

    fn write_segments(
        directory: &Path,
        wals: &BTreeMap<u64, WalSegment>,
        first: u64,
        last: u64,
        kept: &mut Vec<u64>,
    ) -> io::Result<()> {
        let name = directory.join(segment_name(first, last));
        if name.is_file() {
            // A retry after a failed directory sync: the segment must read back whole before its files go.
            read_segment(directory, first, last)?;
            return Ok(());
        }
        let mut bytes = 0u64;
        for id in first..=last {
            if let Some(entry) = wal_lookup(wals, id) {
                bytes += u64::from(entry.len) + 1;
                continue;
            }
            match fs::metadata(directory.join(record_name(id))) {
                Ok(metadata) => bytes += metadata.len() + 1,
                Err(e) if e.kind() == io::ErrorKind::NotFound && first < last => {
                    bytes = u64::MAX;
                    break;
                }
                Err(e) => return Err(e),
            }
        }
        if bytes > SEGMENT_BYTES {
            if first == last {
                kept.push(first);
                return Ok(());
            }
            let middle = first + (last - first) / 2;
            Self::write_segments(directory, wals, first, middle, kept)?;
            return Self::write_segments(directory, wals, middle + 1, last, kept);
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        for id in first..=last {
            let record = match wal_lookup(wals, id) {
                Some(WalRef {
                    file: Some(file),
                    offset,
                    len,
                    crc,
                    ..
                }) => read_wal_payload(&file, offset, len, id, crc)?,
                Some(WalRef {
                    first: wal_first,
                    file: None,
                    offset,
                    len,
                    crc,
                }) => read_wal_payload(
                    &File::open(directory.join(wal_name(wal_first)))?,
                    offset,
                    len,
                    id,
                    crc,
                )?,
                None => fs::read(directory.join(record_name(id)))?,
            };
            if record.contains(&b'\n') {
                return Err(io::Error::other("record spans lines"));
            }
            encoder.write_all(&record)?;
            encoder.write_all(b"\n")?;
        }
        let temporary = directory.join("segment.tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(&encoder.finish()?)?;
        file.sync_all()?;
        fs::rename(temporary, name)?;
        Ok(())
    }

    pub fn append(&mut self, record: &[u8]) -> io::Result<u64> {
        self.append_batch(&[record])
    }

    fn reusable_wal(&self, needed: u64) -> Option<(u64, u64)> {
        let first = self.active_wal?;
        let seg = self.wals.get(&first)?;
        let block = (self.next - 1) / SEGMENT;
        (seg.file.is_some()
            && (seg.first - 1) / SEGMENT == block
            && seg.first + seg.entries.len() as u64 == self.next
            && seg.len.saturating_add(needed) <= SEGMENT_BYTES)
            .then_some((first, seg.len))
    }

    /// Prefix length of `records` that `append_batch` persists in one atomic durable write (`<= SEGMENT_BYTES`).
    pub(super) fn chunk_len(&self, records: &[&[u8]]) -> usize {
        if records.is_empty() {
            return 0;
        }
        let first_framed = framed_len(records[0]);
        if !self.write_wal || first_framed > SEGMENT_BYTES {
            return 1;
        }
        let block = (self.next - 1) / SEGMENT;
        let room = ((block + 1) * SEGMENT - self.next + 1) as usize;
        let mut total = self.reusable_wal(first_framed).map_or(0, |(_, len)| len);
        let mut count = 0;
        for record in records.iter().take(room) {
            let size = framed_len(record);
            if size > SEGMENT_BYTES || total + size > SEGMENT_BYTES {
                break;
            }
            total += size;
            count += 1;
        }
        count
    }

    /// Appends one or more records durably, using a single `write_all_at` + `fdatasync` per WAL segment chunk.
    /// Returns the sequence ID of the last record appended.
    pub fn append_batch(&mut self, records: &[&[u8]]) -> io::Result<u64> {
        let mut idx = 0;
        while idx < records.len() {
            let take = self.chunk_len(&records[idx..]);
            if !self.write_wal || framed_len(records[idx]) > SEGMENT_BYTES {
                // Giant records stay standalone `.record` files so `compacted` and segment splitting stay simple.
                self.set_active_wal(None);
                self.append_legacy(records[idx])?;
            } else {
                self.append_wal_chunk(&records[idx..idx + take])?;
            }
            idx += take;
        }
        Ok(self.last())
    }

    fn append_legacy(&mut self, record: &[u8]) -> io::Result<u64> {
        let id = self.next;
        // A write refused for space deletes the reserve kept for history (`Guard::reserve`) and tries again (#606).
        // A full disk used the reserve up before a restart, so while Core starts the replay snapshot goes next: its
        // recovery writes would fail, Core would never answer, and Clear caches & builds could never reach it (#4442).
        match self.write_atomic(&record_name(id), record) {
            Err(error) if no_space(&error) && self.make_room() => {
                self.write_atomic(&record_name(id), record)?
            }
            written => written?,
        }
        self.next += 1;
        Ok(id)
    }

    fn append_wal_chunk(&mut self, records: &[&[u8]]) -> io::Result<()> {
        match self.write_wal_chunk(records) {
            Err(error) if no_space(&error) && self.writable && self.make_room() => {
                self.write_wal_chunk(records)
            }
            written => written,
        }
    }

    fn write_wal_chunk(&mut self, records: &[&[u8]]) -> io::Result<()> {
        if !self.writable {
            return Err(io::Error::other(
                "journal requires recovery after a write failure",
            ));
        }
        #[cfg(test)]
        if tests::FULL_WRITES.replace(tests::FULL_WRITES.get().saturating_sub(1)) > 0 {
            return Err(io::ErrorKind::StorageFull.into());
        }
        let first_id = self.next;
        let total_bytes: u64 = records.iter().map(|r| framed_len(r)).sum();
        let reuse_active = self.reusable_wal(total_bytes);
        let base_offset = reuse_active.map_or(0, |(_, len)| len);
        let mut buf = Vec::with_capacity(total_bytes as usize);
        let mut new_entries = Vec::with_capacity(records.len());
        for (i, payload) in records.iter().enumerate() {
            let seq = first_id + i as u64;
            let payload_offset = base_offset + buf.len() as u64 + WAL_HEADER as u64;
            let (len, crc) = encode_frame(&mut buf, seq, payload)?;
            new_entries.push((payload_offset, len, crc));
        }
        if let Some((active_first, prev_len)) = reuse_active {
            let seg = self.wals.get_mut(&active_first).unwrap();
            let file = seg.file.as_ref().unwrap();
            if let Err(error) = write_wal_bytes(file, &buf, prev_len) {
                if !no_space(&error)
                    || file
                        .set_len(prev_len)
                        .and_then(|()| sync_wal_data(file))
                        .is_err()
                {
                    self.writable = false;
                }
                return Err(error);
            }
            if let Err(error) = sync_wal_data(file) {
                self.writable = false;
                return Err(error);
            }
            seg.len += buf.len() as u64;
            seg.entries.extend(new_entries);
        } else {
            let path = self.directory.join(wal_name(first_id));
            let file = match OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
            {
                Ok(file) => file,
                Err(error) => {
                    if !no_space(&error) {
                        self.writable = false;
                    }
                    return Err(error);
                }
            };
            if let Err(error) = write_wal_bytes(&file, &buf, 0) {
                drop(file);
                if !no_space(&error)
                    || fs::remove_file(&path)
                        .and_then(|()| sync_directory(&self.directory))
                        .is_err()
                {
                    self.writable = false;
                }
                return Err(error);
            }
            if let Err(error) = sync_wal_data(&file) {
                self.writable = false;
                return Err(error);
            }
            if let Err(error) = sync_directory(&self.directory) {
                self.writable = false;
                return Err(error);
            }
            self.wals.insert(
                first_id,
                WalSegment {
                    first: first_id,
                    file: Some(Arc::new(file)),
                    entries: new_entries,
                    len: buf.len() as u64,
                },
            );
            self.set_active_wal(Some(first_id));
        }
        self.next += records.len() as u64;
        if self.active_wal.is_some_and(|first| {
            (self.next - 1).is_multiple_of(SEGMENT)
                || self
                    .wals
                    .get(&first)
                    .is_some_and(|s| s.len >= SEGMENT_BYTES)
        }) {
            self.set_active_wal(None);
        }
        Ok(())
    }

    /// Switches `active_wal` and drops the previous segment's open file handle so at most one WAL fd stays open.
    fn set_active_wal(&mut self, next: Option<u64>) {
        if let Some(prev) = self.active_wal.filter(|&p| Some(p) != next)
            && let Some(seg) = self.wals.get_mut(&prev)
        {
            seg.file = None;
        }
        self.active_wal = next;
    }

    /// Releases open handles to `.wal` segments completely covered by `compacted_through` (no disk I/O).
    pub(super) fn prune_compacted_wals(&mut self, compacted_through: u64) {
        let active = self.active_wal;
        self.wals.retain(|&first, seg| {
            Some(first) == active || seg.first + seg.entries.len() as u64 - 1 > compacted_through
        });
    }

    fn make_room(&self) -> bool {
        let gone = |name| fs::remove_file(self.directory.join(name)).is_ok();
        gone(crate::workspace::storage::RESERVE) || (self.starting && gone(SNAPSHOT))
    }

    /// Startup is over: a full disk no longer takes the snapshot, so the next start still has it.
    pub fn started(&mut self) {
        self.starting = false;
    }

    /// The replay snapshot (`Local::save_snapshot`), if one was saved.
    pub fn read_snapshot(directory: &Path) -> Option<Vec<u8>> {
        fs::read(directory.join(SNAPSHOT)).ok()
    }

    /// Replaces the snapshot whole. It is only a shortcut: a lost or stale one costs a longer replay, never
    /// records, so it skips the journal's write guard.
    pub fn write_snapshot(&self, bytes: &[u8]) -> io::Result<()> {
        let temporary = self.directory.join("snapshot.tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        let written = (file.write_all(bytes).and_then(|()| file.sync_all()))
            .and_then(|()| fs::rename(&temporary, self.directory.join(SNAPSHOT)));
        if written.is_err() {
            let _ = fs::remove_file(&temporary);
        }
        written
    }

    pub fn read(&mut self, id: u64) -> io::Result<Vec<u8>> {
        if id == 0 || id >= self.next {
            return Err(io::Error::other("record outside journal"));
        }
        if let Some(entry) = wal_lookup(&self.wals, id) {
            match entry.file {
                Some(file) => {
                    return read_wal_payload(&file, entry.offset, entry.len, id, entry.crc);
                }
                None => match File::open(self.directory.join(wal_name(entry.first))) {
                    Ok(file) => {
                        return read_wal_payload(&file, entry.offset, entry.len, id, entry.crc);
                    }
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                    Err(e) => return Err(e),
                },
            }
        }
        match fs::read(self.directory.join(record_name(id))) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            read => return read,
        }
        read_from_segment(&self.directory, id, &mut self.segment)
    }

    fn locate(&self, id: u64) -> RecordSource {
        match wal_lookup(&self.wals, id) {
            Some(entry) => RecordSource::wal(&self.directory, id, entry),
            None => RecordSource::File {
                directory: self.directory.clone(),
                id,
            },
        }
    }

    /// Snapshots file handles/offsets for `first..=last` purely from memory (zero disk I/O under lock).
    pub(super) fn locate_range(&self, first: u64, last: u64) -> Vec<RecordSource> {
        (first..=last).map(|id| self.locate(id)).collect()
    }

    /// Snapshots file handles/offsets for explicit sequence `ids` purely from memory (zero disk I/O under lock).
    pub(super) fn locate_ids(&self, ids: &[u64]) -> Vec<RecordSource> {
        ids.iter().map(|&id| self.locate(id)).collect()
    }

    pub fn directory(&self) -> &Path {
        &self.directory
    }

    pub fn uploading(&self) -> Option<u64> {
        self.uploading.filter(|end| *end > self.saved)
    }

    pub fn begin_upload(&mut self, end: u64) -> io::Result<()> {
        if end <= self.saved || end >= self.next {
            return Err(io::Error::other("invalid upload batch"));
        }
        self.write_atomic("uploading", end.to_string().as_bytes())?;
        self.uploading = Some(end);
        Ok(())
    }

    pub fn writable(&self) -> bool {
        self.writable
    }

    pub(super) fn disable_writes(&mut self) {
        self.writable = false;
    }

    pub fn last(&self) -> u64 {
        self.next - 1
    }
    pub fn saved(&self) -> u64 {
        self.saved
    }

    /// Called only after the API confirms the complete prefix was saved.
    pub fn acknowledge(&mut self, id: u64) -> io::Result<()> {
        if id < self.saved || id >= self.next {
            return Err(io::Error::other("invalid acknowledgement"));
        }
        self.write_atomic("saved", id.to_string().as_bytes())?;
        self.saved = id;
        Ok(())
    }

    fn write_atomic(&mut self, name: &str, bytes: &[u8]) -> io::Result<()> {
        if !self.writable {
            return Err(io::Error::other(
                "journal requires recovery after a write failure",
            ));
        }
        #[cfg(test)]
        if tests::FULL_WRITES.replace(tests::FULL_WRITES.get().saturating_sub(1)) > 0 {
            return Err(io::ErrorKind::StorageFull.into());
        }
        // A failure before the rename leaves the journal as it was (a full disk fails here), so only that write fails.
        let temporary = self.directory.join("pending.tmp");
        let mut file = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        // A partial write gives its space back at once, so a full disk isn't left at zero.
        if let Err(error) = file.write_all(bytes).and_then(|()| file.sync_all()) {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
        // A rename refused for space changed nothing (a full disk can refuse a new directory block), so only that
        // write fails (#211). Any other failed rename, or a failed directory fsync after one, has an uncertain outcome:
        // refuse further writes until reopening, rather than overwrite that record.
        let renamed = fs::rename(&temporary, self.directory.join(name));
        self.writable = renamed.as_ref().is_err_and(no_space);
        if self.writable {
            let _ = fs::remove_file(&temporary);
        }
        renamed?;
        File::open(&self.directory)?.sync_all()?;
        self.writable = true;
        Ok(())
    }
}

/// Errors that guarantee the filesystem refused the change before making it.
fn no_space(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
    )
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::cell::Cell;

    thread_local! {
        /// How many directory syncs fail before they work again.
        pub(super) static FAILED_SYNCS: Cell<u32> = const { Cell::new(0) };
        /// How many WAL `fdatasync` calls fail before they work again.
        pub(super) static FAILED_DATA_SYNCS: Cell<u32> = const { Cell::new(0) };
        /// How many WAL writes write partial bytes then fail with ENOSPC before they work again.
        pub(super) static PARTIAL_FULL_WRITES: Cell<u32> = const { Cell::new(0) };
        /// How many journal writes fail with ENOSPC before they work again.
        pub(in crate::session) static FULL_WRITES: Cell<u32> = const { Cell::new(0) };
    }

    #[test]
    fn a_full_disk_at_startup_gives_the_replay_snapshot_up_for_history() {
        let dir = std::env::temp_dir().join(format!("cloudroom-full-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut journal = Journal::open(&dir).unwrap();
        journal.write_snapshot(b"{}").unwrap();
        // No reserve left: the snapshot makes room, so the startup's recovery record is written (#4442).
        FULL_WRITES.set(1);
        assert_eq!(journal.append(b"recovered").unwrap(), 1);
        assert!(!dir.join(SNAPSHOT).exists());
        // Once started, a full disk fails the write and the snapshot stays for the next start.
        journal.write_snapshot(b"{}").unwrap();
        journal.started();
        FULL_WRITES.set(1);
        assert_eq!(
            journal.append(b"later").unwrap_err().kind(),
            io::ErrorKind::StorageFull
        );
        assert!(dir.join(SNAPSHOT).is_file());
        assert_eq!(journal.last(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn record_files_are_deleted_only_after_a_directory_sync() {
        let dir = std::env::temp_dir().join(format!("cloudroom-sync-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir(&dir).unwrap();
        for id in 1..=SEGMENT {
            fs::write(dir.join(record_name(id)), id.to_string()).unwrap();
        }
        // The segment is renamed in but its sync fails, and so does the retry's: no record file goes either time.
        FAILED_SYNCS.set(2);
        for _ in 0..2 {
            assert!(Journal::compact(&dir, &mut None, SEGMENT).is_err());
            assert!(dir.join(segment_name(1, SEGMENT)).is_file());
            assert!(dir.join(record_name(1)).is_file());
        }
        Journal::compact(&dir, &mut None, SEGMENT).unwrap();
        assert!(!dir.join(record_name(1)).exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_a_rename_refused_for_space_keeps_the_journal_writable() {
        // ENOSPC and EDQUOT keep it writable; EIO, EISDIR and ENOTEMPTY may follow a completed rename, so they lock it.
        use io::ErrorKind::*;
        for (kind, writable) in [
            (StorageFull, true),
            (QuotaExceeded, true),
            (Other, false),
            (IsADirectory, false),
            (DirectoryNotEmpty, false),
        ] {
            assert_eq!(super::no_space(&kind.into()), writable, "{kind:?}");
        }
    }

    #[test]
    fn wal_enospc_rolls_back_and_fdatasync_failure_locks() {
        let dir = std::env::temp_dir().join(format!("cloudroom-wal-full-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut journal = Journal::open(&dir).unwrap();
        journal.set_wal(true);
        assert_eq!(journal.append_batch(&[b"one", b"two"]).unwrap(), 2);
        // Reserve lets a full-disk batch retry and succeed.
        fs::write(dir.join(crate::workspace::storage::RESERVE), b"pad").unwrap();
        FULL_WRITES.set(1);
        assert_eq!(journal.append_batch(&[b"three", b"four"]).unwrap(), 4);
        assert!(!dir.join(crate::workspace::storage::RESERVE).exists());
        // After startup, ENOSPC leaves the journal writable with no partial bytes written.
        journal.started();
        let size_before = fs::metadata(dir.join(wal_name(1))).unwrap().len();
        FULL_WRITES.set(1);
        assert_eq!(
            journal.append_batch(&[b"five", b"six"]).unwrap_err().kind(),
            io::ErrorKind::StorageFull
        );
        assert!(journal.writable());
        assert_eq!(journal.last(), 4);
        assert_eq!(
            fs::metadata(dir.join(wal_name(1))).unwrap().len(),
            size_before
        );
        // Partial write + ENOSPC on existing WAL truncates back cleanly and stays writable.
        PARTIAL_FULL_WRITES.set(1);
        assert_eq!(
            journal
                .append_batch(&[b"five-partial", b"six-partial"])
                .unwrap_err()
                .kind(),
            io::ErrorKind::StorageFull
        );
        assert!(journal.writable());
        assert_eq!(journal.last(), 4);
        assert_eq!(
            fs::metadata(dir.join(wal_name(1))).unwrap().len(),
            size_before
        );
        // Partial write + ENOSPC on a brand-new WAL removes the file cleanly and stays writable.
        journal.set_active_wal(None);
        PARTIAL_FULL_WRITES.set(1);
        assert_eq!(
            journal.append(b"new-wal-partial").unwrap_err().kind(),
            io::ErrorKind::StorageFull
        );
        assert!(journal.writable());
        assert!(!dir.join(wal_name(5)).exists());
        assert_eq!(journal.append(b"five").unwrap(), 5);
        // Failed rollback sync after partial ENOSPC locks the journal.
        PARTIAL_FULL_WRITES.set(1);
        FAILED_DATA_SYNCS.set(1);
        assert_eq!(
            journal.append(b"rollback-sync-fail").unwrap_err().kind(),
            io::ErrorKind::StorageFull
        );
        assert!(!journal.writable());
        assert!(journal.append(b"blocked").is_err());
        drop(journal);
        let mut reopened = Journal::open(&dir).unwrap();
        reopened.set_wal(true);
        assert_eq!(reopened.last(), 5);
        assert_eq!(reopened.read(5).unwrap(), b"five");
        // A failed fdatasync after a complete write leaves durability uncertain and locks until reopened.
        FAILED_DATA_SYNCS.set(1);
        assert!(reopened.append(b"uncertain").is_err());
        assert!(!reopened.writable());
        assert!(reopened.append(b"blocked").is_err());
        drop(reopened);
        let mut after_uncertain = Journal::open(&dir).unwrap();
        assert_eq!(after_uncertain.last(), 6);
        assert_eq!(after_uncertain.read(6).unwrap(), b"uncertain");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn rotated_unsaved_wals_keep_at_most_one_open_handle() {
        let dir = std::env::temp_dir().join(format!("cloudroom-wal-fds-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut journal = Journal::open(&dir).unwrap();
        journal.set_wal(true);
        let batch = vec![b"x".as_slice(); SEGMENT as usize];
        for _ in 0..3 {
            journal.append_batch(&batch).unwrap();
        }
        journal.append(b"tail").unwrap();
        assert_eq!(journal.saved(), 0);
        assert_eq!(journal.wals.len(), 4);
        assert_eq!(
            journal.wals.values().filter(|s| s.file.is_some()).count(),
            1
        );
        drop(journal);

        let mut reopened = Journal::open(&dir).unwrap();
        assert_eq!(reopened.wals.len(), 4);
        assert_eq!(
            reopened.wals.values().filter(|s| s.file.is_some()).count(),
            1
        );
        assert_eq!(reopened.read(1).unwrap(), b"x");
        reopened.set_wal(false);
        assert_eq!(
            reopened.wals.values().filter(|s| s.file.is_some()).count(),
            0
        );
        fs::remove_dir_all(&dir).unwrap();
    }
}
