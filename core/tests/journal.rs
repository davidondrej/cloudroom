use cloudroom::session::Journal;
use std::{
    fs,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant},
    time::{SystemTime, UNIX_EPOCH},
};

struct Directory(PathBuf);
impl Directory {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let name = format!(
            "cloudroom-journal-{}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        Self(std::env::temp_dir().join(name))
    }
}
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn pending_records_and_acknowledgements_survive_restart() {
    let dir = Directory::new();
    let mut journal = Journal::open(&dir.0).unwrap();
    assert_eq!(journal.append(b"first native record\n").unwrap(), 1);
    assert_eq!(
        journal.append("early input: héllo\n".as_bytes()).unwrap(),
        2
    );
    journal.acknowledge(1).unwrap();
    assert!(journal.acknowledge(3).is_err());
    assert!(Journal::open(&dir.0).is_err());
    drop(journal);
    fs::write(dir.0.join("pending.tmp"), b"incomplete write").unwrap();
    let mut journal = Journal::open(&dir.0).unwrap();
    assert_eq!((journal.saved(), journal.last()), (1, 2));
    assert_eq!(journal.read(2).unwrap(), "early input: héllo\n".as_bytes());
    assert_eq!(journal.append(b"third").unwrap(), 3);
    journal.acknowledge(3).unwrap();
    journal.acknowledge(3).unwrap();
    assert!(journal.acknowledge(2).is_err());
    drop(journal);
    assert_eq!(Journal::open(&dir.0).unwrap().saved(), 3);
}

/// Writes records straight to files: appending thousands of them fsyncs each one.
fn records(dir: &Directory, count: u64, record: impl Fn(u64) -> Vec<u8>) {
    fs::create_dir(&dir.0).unwrap();
    for id in 1..=count {
        fs::write(dir.0.join(format!("{id:020}.record")), record(id)).unwrap();
    }
}

#[test]
fn saved_records_fold_into_segments_and_stay_readable() {
    let dir = Directory::new();
    let record = |id: u64| format!("{{\"sequence\":{id}}}").into_bytes();
    let file = |id: u64| dir.0.join(format!("{id:020}.record"));
    records(&dir, 2060, record);
    let mut journal = Journal::open(&dir.0).unwrap();
    journal.acknowledge(2059).unwrap();
    drop(journal);
    // A failed pass keeps its place and the next one retries it.
    fs::remove_file(file(5)).unwrap();
    fs::create_dir(file(5)).unwrap();
    let mut next = None;
    assert!(Journal::compact(&dir.0, &mut next, 2059).is_err());
    assert_eq!(next, Some(0));
    fs::remove_dir(file(5)).unwrap();
    fs::write(file(5), record(5)).unwrap();
    Journal::compact(&dir.0, &mut next, 2059).unwrap();
    // Two whole blocks of saved records; the rest stay files, and uploads read the unsaved ones.
    assert_eq!(next, Some(2));
    let files = fs::read_dir(&dir.0).unwrap().count();
    assert!(files < 20, "{files} files left");
    assert!(file(2060).is_file());
    // A file an interrupted run left behind breaks neither a restart from the snapshot's cursor (here that file)
    // nor a full one, and the next run, which starts at the segments' last block, deletes it.
    fs::write(file(2000), record(2000)).unwrap();
    for known in [2000, 0] {
        let journal = Journal::open_from(&dir.0, || known).unwrap();
        assert_eq!((journal.saved(), journal.last()), (2059, 2060));
    }
    let mut journal = Journal::open_from(&dir.0, || 2000).unwrap();
    for id in [1, 5, 1024, 1025, 2000, 2048, 2049, 2060] {
        assert_eq!(journal.read(id).unwrap(), record(id));
    }
    assert_eq!(journal.append(&record(2061)).unwrap(), 2061);
    let mut next = None;
    Journal::compact(&dir.0, &mut next, journal.saved()).unwrap();
    assert!(!file(2000).exists());
    assert_eq!(journal.read(2000).unwrap(), record(2000));
}

#[test]
fn large_records_split_segments_so_a_read_decompresses_little() {
    let dir = Directory::new();
    // 20 KiB records: the first 1,024 are 20 MiB, so each segment takes 256 (5 MiB). Record 1000 is over 8 MiB on its
    // own, so it stays a file, and the small block after it still folds into one segment.
    let record = |id: u64| {
        let size = match id {
            1000 => 9 << 20,
            ..=1024 => 20 << 10,
            _ => 10,
        };
        format!("{{\"sequence\":{id},\"text\":\"{}\"}}", "x".repeat(size)).into_bytes()
    };
    records(&dir, 2048, record);
    let mut journal = Journal::open(&dir.0).unwrap();
    journal.acknowledge(2048).unwrap();
    Journal::compact(&dir.0, &mut None, 2048).unwrap();
    let mut segments: Vec<_> = (fs::read_dir(&dir.0).unwrap())
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.ends_with(".jsonl.gz"))
        .collect();
    segments.sort();
    assert!(segments[0].starts_with("00000000000000000001-00000000000000000256"));
    assert!(
        segments
            .last()
            .unwrap()
            .starts_with("00000000000000001025-00000000000000002048")
    );
    let files: Vec<_> = (fs::read_dir(&dir.0).unwrap())
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.ends_with(".record"))
        .collect();
    assert_eq!(files, ["00000000000000001000.record"]);
    for id in [1, 256, 257, 999, 1000, 1001, 1024, 1025, 2048] {
        assert_eq!(journal.read(id).unwrap(), record(id));
    }
    drop(journal);
    assert_eq!(Journal::open(&dir.0).unwrap().last(), 2048);
}

#[test]
fn an_oversized_segment_fails_without_being_decompressed_whole() {
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;
    let dir = Directory::new();
    records(&dir, 1030, |id| id.to_string().into_bytes());
    // A segment whose 1,024 lines decompress to 9 MiB, from 9 KiB each.
    let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
    for _ in 1..=1024 {
        encoder.write_all(&[b'x'; 9 << 10]).unwrap();
        encoder.write_all(b"\n").unwrap();
    }
    let segment = dir
        .0
        .join("00000000000000000001-00000000000000001024.jsonl.gz");
    fs::write(&segment, encoder.finish().unwrap()).unwrap();
    for id in 1..=1024 {
        fs::remove_file(dir.0.join(format!("{id:020}.record"))).unwrap();
    }
    let mut journal = Journal::open(&dir.0).unwrap();
    assert_eq!(journal.last(), 1030);
    let error = journal.read(1).unwrap_err().to_string();
    assert!(error.contains("oversized"), "{error}");
    assert_eq!(journal.read(1025).unwrap(), b"1025");
}

#[test]
fn gaps_and_uncertain_writes_fail_closed() {
    let dir = Directory::new();
    let mut journal = Journal::open(&dir.0).unwrap();
    journal.set_wal(false);
    journal.append(b"preserved").unwrap();
    // A write that fails before its rename (a full disk) changes nothing, so the next write may go ahead.
    fs::create_dir(dir.0.join("pending.tmp")).unwrap();
    assert!(journal.append(b"failed").is_err());
    fs::remove_dir(dir.0.join("pending.tmp")).unwrap();
    assert_eq!(journal.append(b"second").unwrap(), 2);
    // A rename that failed for anything but space (here EISDIR) is uncertain: nothing is written until the journal
    // is reopened. A rename refused for space keeps it writable (outbox.rs tests, #211).
    fs::create_dir(dir.0.join("00000000000000000003.record")).unwrap();
    assert!(journal.append(b"failed").is_err());
    fs::remove_dir(dir.0.join("00000000000000000003.record")).unwrap();
    assert!(journal.append(b"must not retry silently").is_err());
    drop(journal);
    let mut journal = Journal::open(&dir.0).unwrap();
    journal.set_wal(false);
    assert_eq!(journal.read(1).unwrap(), b"preserved");
    assert_eq!(journal.append(b"explicit recovery").unwrap(), 3);
    drop(journal);
    fs::remove_file(dir.0.join("00000000000000000001.record")).unwrap();
    assert!(Journal::open(&dir.0).is_err());
}

#[test]
fn journal_survives_killed_writer() {
    const CHILD_DIRECTORY: &str = "CLOUDROOM_JOURNAL_TEST_CHILD";
    if let Some(directory) = std::env::var_os(CHILD_DIRECTORY) {
        let directory = PathBuf::from(directory);
        let mut journal = Journal::open(&directory).unwrap();
        journal.append(b"saved fixture record").unwrap();
        journal.acknowledge(1).unwrap();
        journal.append(b"pending fixture record").unwrap();
        fs::write(directory.join("pending.tmp"), b"partial next record").unwrap();
        fs::write(directory.join("ready"), b"ready").unwrap();
        loop {
            thread::park();
        }
    }

    // Always reap this test's child, including on an assertion failure.
    struct Writer(Child);
    impl Drop for Writer {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let directory = Directory::new();
    let mut writer = Writer(
        Command::new(std::env::current_exe().unwrap())
            .env_clear()
            .env(CHILD_DIRECTORY, &directory.0)
            .args(["--exact", "journal_survives_killed_writer", "--nocapture"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while !directory.0.join("ready").exists() {
        assert!(
            writer.0.try_wait().unwrap().is_none(),
            "writer exited early"
        );
        assert!(Instant::now() < deadline, "writer did not become ready");
        thread::sleep(Duration::from_millis(10));
    }
    writer.0.kill().unwrap();
    assert!(!writer.0.wait().unwrap().success());
    let mut recovered = Journal::open(&directory.0).unwrap();
    assert_eq!((recovered.saved(), recovered.last()), (1, 2));
    assert_eq!(recovered.read(2).unwrap(), b"pending fixture record");
    assert_eq!(recovered.append(b"after recovery").unwrap(), 3);
    assert_eq!(recovered.read(1).unwrap(), b"saved fixture record");
}

#[test]
fn a_full_disk_tells_the_user_the_way_in() {
    use cloudroom::session::Error;
    // A locked journal answers every message and Stop with this, so it must name the only command that still works (#211).
    for detail in [
        "session journal is not writable",
        "No space left on device (os error 28)",
    ] {
        let message = Error::Storage(detail.into()).message();
        assert!(message.contains("room-cli vm run --thread"), "{message}");
    }
    assert!(
        !Error::Storage("saved history: invalid".into())
            .message()
            .contains("room-cli")
    );
}

#[test]
fn wal_torn_tail_recovers_and_mid_file_corruption_fails_closed() {
    use flate2::Crc;
    use std::io::Write;
    let dir = Directory::new();
    let mut journal = Journal::open(&dir.0).unwrap();
    journal.set_wal(true);
    assert_eq!(
        journal
            .append_batch(&[b"r1", b"r2", b"r3", b"r4", b"r5"])
            .unwrap(),
        5
    );
    drop(journal);
    let wal = dir.0.join("00000000000000000001.wal");
    let clean_len = fs::metadata(&wal).unwrap().len();

    // 1. Truncated header at EOF truncates cleanly.
    fs::OpenOptions::new()
        .append(true)
        .open(&wal)
        .unwrap()
        .write_all(b"CRW1\x06")
        .unwrap();
    let mut j = Journal::open(&dir.0).unwrap();
    assert_eq!(j.last(), 5);
    assert_eq!(fs::metadata(&wal).unwrap().len(), clean_len);
    assert_eq!(j.read(5).unwrap(), b"r5");
    drop(j);

    // 2. Valid header (valid hdr_crc) with truncated payload at EOF truncates cleanly.
    let mut prefix = [0u8; 16];
    prefix[..4].copy_from_slice(b"CRW1");
    prefix[4..12].copy_from_slice(&6u64.to_le_bytes());
    prefix[12..16].copy_from_slice(&100u32.to_le_bytes());
    let mut hdr_crc = Crc::new();
    hdr_crc.update(&prefix);
    let mut partial = Vec::new();
    partial.extend_from_slice(&prefix);
    partial.extend_from_slice(&hdr_crc.sum().to_le_bytes());
    partial.extend_from_slice(&0u32.to_le_bytes());
    partial.extend_from_slice(b"short");
    fs::OpenOptions::new()
        .append(true)
        .open(&wal)
        .unwrap()
        .write_all(&partial)
        .unwrap();
    assert_eq!(Journal::open(&dir.0).unwrap().last(), 5);
    assert_eq!(fs::metadata(&wal).unwrap().len(), clean_len);

    // 3. Zero-filled trailing bytes at EOF truncate cleanly.
    fs::OpenOptions::new()
        .append(true)
        .open(&wal)
        .unwrap()
        .write_all(&[0u8; 64])
        .unwrap();
    assert_eq!(Journal::open(&dir.0).unwrap().last(), 5);
    assert_eq!(fs::metadata(&wal).unwrap().len(), clean_len);

    // 4. Corrupt checksum on a complete final frame fails closed without truncating it.
    let mut j = Journal::open(&dir.0).unwrap();
    j.set_wal(true);
    assert_eq!(j.append(b"r6-tail").unwrap(), 6);
    drop(j);
    let mut bytes = fs::read(&wal).unwrap();
    let with_r6_len = bytes.len() as u64;
    *bytes.last_mut().unwrap() ^= 0xff;
    fs::write(&wal, &bytes).unwrap();
    assert!(Journal::open(&dir.0).is_err());
    assert_eq!(fs::metadata(&wal).unwrap().len(), with_r6_len);
    fs::write(&wal, &bytes[..clean_len as usize]).unwrap();

    // 5. Corrupt byte in frame 2's length fails closed via hdr_crc without truncating frames 3..5.
    let clean_bytes = fs::read(&wal).unwrap();
    let frame2_len_offset = (24 + 2) + 12; // after frame 1 (24-byte hdr + 2-byte "r1") + len field offset
    let mut bad_len = clean_bytes.clone();
    bad_len[frame2_len_offset + 1] ^= 0x10;
    fs::write(&wal, &bad_len).unwrap();
    assert!(Journal::open(&dir.0).is_err());
    assert_eq!(fs::metadata(&wal).unwrap().len(), clean_len);
    fs::write(&wal, &clean_bytes).unwrap();

    // 6. Incomplete tail frame at or below saved or uploading cursor fails closed without truncating disk.
    let mut j = Journal::open(&dir.0).unwrap();
    j.acknowledge(4).unwrap();
    j.begin_upload(5).unwrap();
    drop(j);
    let mut short_tail = clean_bytes.clone();
    short_tail.pop();
    fs::write(&wal, &short_tail).unwrap();
    assert!(Journal::open(&dir.0).is_err());
    assert_eq!(fs::metadata(&wal).unwrap().len(), clean_len - 1);
    fs::write(&wal, &clean_bytes).unwrap();

    // 7. Mixed journal (WAL + 2 legacy .record files): snapshot open still rejects corrupted WAL.
    let mut j = Journal::open(&dir.0).unwrap();
    j.set_wal(false);
    assert_eq!(j.append(b"r6-legacy").unwrap(), 6);
    assert_eq!(j.append(b"r7-legacy").unwrap(), 7);
    drop(j);
    let mut corrupt_mid = clean_bytes.clone();
    corrupt_mid[24] ^= 0xff;
    fs::write(&wal, &corrupt_mid).unwrap();
    assert!(Journal::open_from(&dir.0, || 7).is_err());

    // 8. 8 MiB WAL segment cap rotates both sequential and batched 5 MiB records into <= 8 MiB WALs.
    let cap_dir = Directory::new();
    let five_mb = vec![b'a'; 5 << 20];
    let mut cap = Journal::open(&cap_dir.0).unwrap();
    cap.set_wal(true);
    assert_eq!(cap.append(&five_mb).unwrap(), 1);
    assert_eq!(cap.append(&five_mb).unwrap(), 2);
    assert_eq!(cap.append_batch(&[&five_mb, &five_mb]).unwrap(), 4);
    for first in [1u64, 2, 3, 4] {
        let p = cap_dir.0.join(format!("{first:020}.wal"));
        assert!(p.is_file(), "expected separate WAL at {first}");
        assert!(fs::metadata(&p).unwrap().len() <= 8 << 20);
    }
    assert_eq!(cap.read(4).unwrap().len(), 5 << 20);
}

#[test]
fn wal_sequence_overflow_fails_closed() {
    use flate2::Crc;
    use std::io::Write;

    let dir = Directory::new();
    fs::create_dir(&dir.0).unwrap();
    let wal = dir.0.join(format!("{}.wal", u64::MAX));
    fs::write(dir.0.join(format!("{}.record", u64::MAX)), b"").unwrap();
    let mut file = fs::File::create(&wal).unwrap();
    for seq in [u64::MAX, 0] {
        let mut prefix = [0u8; 16];
        prefix[..4].copy_from_slice(b"CRW1");
        prefix[4..12].copy_from_slice(&seq.to_le_bytes());
        let mut crc = Crc::new();
        crc.update(&prefix);
        file.write_all(&prefix).unwrap();
        file.write_all(&crc.sum().to_le_bytes()).unwrap();
        let mut crc = Crc::new();
        crc.update(&seq.to_le_bytes());
        crc.update(&0u32.to_le_bytes());
        file.write_all(&crc.sum().to_le_bytes()).unwrap();
    }
    drop(file);

    assert!(Journal::open(&dir.0).is_err());
}

#[test]
fn wal_mixed_legacy_compaction_and_sigkill_recovery() {
    const CHILD_WAL_DIR: &str = "CLOUDROOM_JOURNAL_WAL_CHILD";
    if let Some(directory) = std::env::var_os(CHILD_WAL_DIR) {
        let mut journal = Journal::open(&PathBuf::from(directory)).unwrap();
        journal.set_wal(true);
        for n in 1u64..=u64::MAX {
            let payload = format!("{{\"sequence\":{n},\"kind\":\"tick\"}}");
            journal.append(payload.as_bytes()).unwrap();
            if n == 5 {
                let _ = fs::write(journal.directory().join("ready"), b"ok");
            }
        }
        return;
    }

    // Mixed legacy .record + .wal across a 1,024-record block boundary, compacted cleanly.
    let dir = Directory::new();
    let rec = |id: u64| format!("{{\"sequence\":{id}}}").into_bytes();
    let mut journal = Journal::open(&dir.0).unwrap();
    journal.set_wal(false);
    for id in 1..=10 {
        assert_eq!(journal.append(&rec(id)).unwrap(), id);
    }
    journal.set_wal(true);
    let batch: Vec<Vec<u8>> = (11..=1030).map(rec).collect();
    let slices: Vec<&[u8]> = batch.iter().map(Vec::as_slice).collect();
    assert_eq!(journal.append_batch(&slices).unwrap(), 1030);
    assert!(dir.0.join("00000000000000000011.wal").is_file());
    assert!(dir.0.join("00000000000000001025.wal").is_file());
    journal.acknowledge(1025).unwrap();
    drop(journal);

    let mut next = None;
    Journal::compact(&dir.0, &mut next, 1025).unwrap();
    assert_eq!(next, Some(1));
    assert!(!dir.0.join("00000000000000000001.record").exists());
    assert!(!dir.0.join("00000000000000000011.wal").exists());
    assert!(dir.0.join("00000000000000001025.wal").is_file());

    let mut reopened = Journal::open(&dir.0).unwrap();
    assert_eq!((reopened.saved(), reopened.last()), (1025, 1030));
    for id in [1, 10, 11, 500, 1024, 1025, 1030] {
        assert_eq!(reopened.read(id).unwrap(), rec(id));
    }
    reopened.set_wal(true);
    assert_eq!(reopened.append(&rec(1031)).unwrap(), 1031);
    drop(reopened);

    // SIGKILL during active WAL writes recovers cleanly with contiguous valid records.
    let kill_dir = Directory::new();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .env_clear()
        .env(CHILD_WAL_DIR, &kill_dir.0)
        .env("CLOUDROOM_JOURNAL_WAL", "1")
        .args([
            "--exact",
            "wal_mixed_legacy_compaction_and_sigkill_recovery",
            "--nocapture",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while !kill_dir.0.join("ready").exists() {
        assert!(
            child.try_wait().unwrap().is_none(),
            "wal writer exited early"
        );
        assert!(Instant::now() < deadline, "wal writer did not start");
        thread::sleep(Duration::from_millis(5));
    }
    thread::sleep(Duration::from_millis(15));
    assert!(
        child.try_wait().unwrap().is_none(),
        "wal writer must still be running when killed"
    );
    child.kill().unwrap();
    assert!(!child.wait().unwrap().success());
    let mut recovered = Journal::open(&kill_dir.0).unwrap();
    assert!(
        recovered.last() >= 5,
        "expected at least 5 durable WAL records"
    );
    for id in [1, 5, recovered.last()] {
        let got = recovered.read(id).unwrap();
        assert_eq!(
            got,
            format!("{{\"sequence\":{id},\"kind\":\"tick\"}}").as_bytes()
        );
    }
    recovered.set_wal(true);
    let next_id = recovered.last() + 1;
    assert_eq!(recovered.append(b"after-kill").unwrap(), next_id);
}
