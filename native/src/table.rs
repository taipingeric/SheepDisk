//! Reads the master file table of an NTFS disk. It describes every file on the disk, so one long
//! read replaces opening each folder. Windows allows this only to administrators.
//!
//! The table is a list of records of equal size. One file has one base record and, when that is
//! full, extension records that point back to it. Nothing here writes to the disk.

use crate::{Counters, Folder};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{mpsc, Mutex};

const ROOT: u32 = 5;
const FIRST_NORMAL: u32 = 24; // lower numbers are the file system's own files
const CHUNK: u64 = 4 << 20;

const USED: u8 = 1;
const DIR: u8 = 2;
const LINK: u8 = 4;

const ATTRIBUTE_NAME: u32 = 0x30;
const ATTRIBUTE_DATA: u32 = 0x80;
const ATTRIBUTE_REPARSE: u32 = 0xC0;
const ATTRIBUTE_END: u32 = 0xFFFF_FFFF;
const NAME_IS_SHORT_FORM: u8 = 2;
const COMPRESSED_OR_SPARSE: u16 = 0x8001;
const TAG_STANDS_FOR_ANOTHER_NAME: u32 = 0x2000_0000;
const WOF_STREAM: &str = "WofCompressedData"; // the real contents of files compressed by Windows itself

fn u16_at(b: &[u8], at: usize) -> Option<u16> { Some(u16::from_le_bytes(b.get(at..at + 2)?.try_into().ok()?)) }
fn u32_at(b: &[u8], at: usize) -> Option<u32> { Some(u32::from_le_bytes(b.get(at..at + 4)?.try_into().ok()?)) }
fn u64_at(b: &[u8], at: usize) -> Option<u64> { Some(u64::from_le_bytes(b.get(at..at + 8)?.try_into().ok()?)) }
fn bad(text: &str) -> io::Error { io::Error::new(io::ErrorKind::InvalidData, text) }

/// A piece of the table on the disk, in clusters.
#[derive(Clone, Copy)]
struct Run { from: u64, to: u64, count: u64 }

struct Name { record: u32, parent: u32, part: u16, len: u16, at: u32 }

/// What one thread found.
#[derive(Default)]
struct Part {
    records: Vec<(u32, u64, u8)>, // number, size, flags; extension records only add size
    names: Vec<Name>,
    text: Vec<u8>,
    runs: Vec<Run>, // more pieces of the table itself
}

/// Undoes the check marks that NTFS puts at the end of every 512 bytes. None if a write was under way.
fn repair(r: &mut [u8]) -> Option<()> {
    if r.get(..4)? != b"FILE" { return None; }
    let marks = u16_at(r, 4)? as usize;
    let count = u16_at(r, 6)? as usize;
    let mark = u16_at(r, marks)?;
    for i in 1..count {
        let end = i * 512 - 2;
        if u16_at(r, end)? != mark { return None; }
        let real = u16_at(r, marks + i * 2)?;
        r[end..end + 2].copy_from_slice(&real.to_le_bytes());
    }
    Some(())
}

fn runs_of(a: &[u8]) -> Option<Vec<Run>> {
    let mut at = u16_at(a, 32)? as usize;
    let mut from = u64_at(a, 16)?;
    let mut to = 0i64;
    let mut runs = Vec::new();
    loop {
        let head = *a.get(at)?;
        if head == 0 { return Some(runs); }
        let (n, m) = ((head & 15) as usize, (head >> 4) as usize);
        if n == 0 || n > 8 || m == 0 || m > 8 { return None; }
        let mut count = [0u8; 8];
        count[..n].copy_from_slice(a.get(at + 1..at + 1 + n)?);
        let bytes = a.get(at + 1 + n..at + 1 + n + m)?;
        let mut step = [if bytes[m - 1] & 0x80 != 0 { 0xFF } else { 0 }; 8];
        step[..m].copy_from_slice(bytes);
        to = to.checked_add(i64::from_le_bytes(step))?;
        let count = u64::from_le_bytes(count);
        runs.push(Run { from, to: u64::try_from(to).ok()?, count });
        from = from.checked_add(count)?;
        at += 1 + n + m;
    }
}

/// Calls `f` with the kind and the bytes of each attribute of a repaired record.
fn attributes(r: &[u8], mut f: impl FnMut(u32, &[u8]) -> Option<()>) -> Option<()> {
    let mut at = u16_at(r, 20)? as usize;
    loop {
        let kind = u32_at(r, at)?;
        if kind == ATTRIBUTE_END { return Some(()); }
        let len = u32_at(r, at + 4)? as usize;
        if len < 24 { return None; }
        f(kind, r.get(at..at + len)?)?;
        at += len;
    }
}

fn is_named(a: &[u8], name: &str) -> Option<bool> {
    let len = a[9] as usize;
    let at = u16_at(a, 10)? as usize;
    let have = a.get(at..at + len * 2)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]]));
    Some(have.eq(name.encode_utf16()))
}

fn value(a: &[u8]) -> Option<&[u8]> {
    let at = u16_at(a, 20)? as usize;
    a.get(at..at + u32_at(a, 16)? as usize)
}

/// Space in use, counted the way Windows reports it for the file.
fn space(a: &[u8]) -> Option<u64> {
    if a[8] == 0 { return Some((u32_at(a, 16)? as u64 + 7) & !7); } // kept inside the record
    if u64_at(a, 16)? != 0 { return Some(0); } // a later piece; the first one has the total
    if u16_at(a, 12)? & COMPRESSED_OR_SPARSE != 0 && u16_at(a, 32)? >= 72 { u64_at(a, 64) } else { u64_at(a, 40) }
}

impl Part {
    fn add(&mut self, r: &mut [u8], number: u32, part: u16, counters: &mut (u64, u64)) -> Option<()> {
        repair(r)?;
        let flags = u16_at(r, 22)?;
        if flags & 1 == 0 { return None; }
        let base = (u64_at(r, 32)? & 0xFFFF_FFFF_FFFF) as u32;
        let is_base = u64_at(r, 32)? == 0;
        let record = if is_base { number } else { base };
        let mut state = if is_base { USED | if flags & 2 != 0 { DIR } else { 0 } } else { 0 };
        let mut size = 0;
        attributes(r, |kind, a| {
            match kind {
                ATTRIBUTE_NAME => {
                    let v = value(a)?;
                    if *v.get(65)? == NAME_IS_SHORT_FORM { return Some(()); }
                    let wide = v.get(66..66 + v[64] as usize * 2)?.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]]));
                    let at = self.text.len();
                    for c in char::decode_utf16(wide) {
                        self.text.extend_from_slice(c.unwrap_or(char::REPLACEMENT_CHARACTER).encode_utf8(&mut [0; 4]).as_bytes());
                    }
                    let parent = (u64_at(v, 0)? & 0xFFFF_FFFF_FFFF) as u32;
                    self.names.push(Name { record, parent, part, len: (self.text.len() - at) as u16, at: u32::try_from(at).ok()? });
                }
                ATTRIBUTE_DATA if a[9] == 0 => {
                    size += space(a)?;
                    if record == 0 && a[8] != 0 { self.runs.extend(runs_of(a)?); }
                }
                ATTRIBUTE_DATA if is_named(a, WOF_STREAM)? => size += space(a)?,
                ATTRIBUTE_REPARSE if a[8] == 0 => {
                    if u32_at(value(a)?, 0)? & TAG_STANDS_FOR_ANOTHER_NAME != 0 { state |= LINK; }
                }
                _ => {}
            }
            Some(())
        })?;
        counters.0 += size;
        counters.1 += (state & (USED | DIR) == USED) as u64;
        self.records.push((record, size, state));
        Some(())
    }
}

/// Returns the folders of the disk in the form that `build` takes, and how many there are.
pub fn read(disk: &mut File, small: u64, threads: usize, counters: &Counters) -> io::Result<(Vec<Folder>, usize)> {
    let mut boot = [0u8; 4096];
    disk.seek(SeekFrom::Start(0))?;
    disk.read_exact(&mut boot)?;
    if &boot[3..11] != b"NTFS    " { return Err(bad("not an NTFS disk")); }
    let sector = u16::from_le_bytes([boot[11], boot[12]]) as u64;
    let cluster = sector * if boot[13] > 0x80 { 1u64 << (256 - boot[13] as u32).min(31) } else { boot[13] as u64 };
    let code = boot[64] as i8;
    let record_size = if code > 0 { code as u64 * cluster } else { 1u64 << (-(code as i32)).min(31) };
    if !(512..=65536).contains(&record_size) || cluster < record_size || cluster > CHUNK || cluster % record_size != 0 {
        return Err(bad("unusual record size"));
    }
    let start = u64::from_le_bytes(boot[48..56].try_into().unwrap()).checked_mul(cluster).ok_or_else(|| bad("bad boot sector"))?;

    // The first record describes the table itself.
    let mut first = vec![0u8; cluster as usize];
    disk.seek(SeekFrom::Start(start))?;
    disk.read_exact(&mut first)?;
    let first = &mut first[..record_size as usize];
    let mut length = 0;
    let mut runs = Vec::new();
    repair(first).and_then(|_| attributes(first, |kind, a| {
        if kind == ATTRIBUTE_DATA && a[9] == 0 && a[8] != 0 && u64_at(a, 16)? == 0 {
            length = u64_at(a, 56)?; // the part that was ever written
            runs = runs_of(a)?;
        }
        Some(())
    })).ok_or_else(|| bad("bad first record"))?;
    let total = u32::try_from(length / record_size).map_err(|_| bad("table too large"))?;
    let clusters = length.div_ceil(cluster);

    let mut parts: Vec<Part> = Vec::new();
    let mut covered = 0;
    while covered < clusters {
        // A table in many pieces lists the later pieces in records that lie in the earlier ones.
        runs.sort_by_key(|r| r.from);
        let ready: Vec<Run> = runs.iter().copied().filter(|r| r.from >= covered).scan(covered, |next, r| {
            (r.from == *next).then(|| { *next += r.count; r })
        }).collect();
        if ready.is_empty() { return Err(bad("a piece of the table is missing")); }
        let offset = parts.len();
        parts.extend(read_runs(disk, &ready, cluster, record_size, total, threads, offset, counters)?);
        covered = ready.last().map_or(covered, |r| r.from + r.count);
        for p in &mut parts[offset..] { runs.append(&mut p.runs); }
        runs.sort_by_key(|r| r.from);
        runs.dedup_by_key(|r| r.from);
    }
    Ok(tree(&parts, total, small))
}

#[allow(clippy::too_many_arguments)]
fn read_runs(disk: &mut File, runs: &[Run], cluster: u64, record_size: u64, total: u32, threads: usize, offset: usize, counters: &Counters) -> io::Result<Vec<Part>> {
    let (send, receive) = mpsc::sync_channel::<(u64, Vec<u8>)>(threads * 2);
    let receive = Mutex::new(receive);
    std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads).map(|i| {
            let receive = &receive;
            scope.spawn(move || {
                let mut part = Part::default();
                loop {
                    let next = receive.lock().unwrap().recv();
                    let Ok((first, mut data)) = next else { return part };
                    let mut count = (0, 0);
                    for (k, r) in data.chunks_exact_mut(record_size as usize).enumerate() {
                        let number = first + k as u64;
                        if number < total as u64 { part.add(r, number as u32, (offset + i) as u16, &mut count); }
                    }
                    counters.bytes.fetch_add(count.0, Relaxed);
                    counters.files.fetch_add(count.1, Relaxed);
                }
            })
        }).collect();
        let step = CHUNK / cluster;
        let result = runs.iter().try_for_each(|run| {
            let mut done = 0;
            while done < run.count {
                let n = step.min(run.count - done);
                let mut data = vec![0u8; (n * cluster) as usize];
                disk.seek(SeekFrom::Start((run.to + done) * cluster))?;
                disk.read_exact(&mut data)?;
                send.send(((run.from + done) * cluster / record_size, data)).map_err(|_| bad("stopped"))?;
                done += n;
            }
            Ok(())
        });
        drop(send);
        let parts = workers.into_iter().map(|w| w.join().unwrap()).collect();
        result.map(|_: ()| parts)
    })
}

fn tree(parts: &[Part], total: u32, small: u64) -> (Vec<Folder>, usize) {
    let total = total as usize;
    let mut sizes = vec![0u64; total];
    let mut flags = vec![0u8; total];
    // Where the names inside each folder start, once sorted by folder.
    let mut starts = vec![0u32; total + 1];
    for p in parts {
        for &(record, size, state) in &p.records {
            let Some(s) = sizes.get_mut(record as usize) else { continue };
            *s += size;
            flags[record as usize] |= state;
        }
        for n in &p.names { if (n.parent as usize) < total { starts[n.parent as usize + 1] += 1; } }
    }
    for i in 0..total { starts[i + 1] += starts[i]; }
    let mut next = starts.clone();
    let mut sorted: Vec<Option<&Name>> = vec![None; starts[total] as usize];
    for n in parts.iter().flat_map(|p| &p.names) {
        let Some(at) = next.get_mut(n.parent as usize).filter(|_| (n.parent as usize) < total) else { continue };
        sorted[*at as usize] = Some(n);
        *at += 1;
    }

    let folder = |id, parent, name| Folder { id, parent, name, denied: false, skipped: false, files: vec![], small: (0, 0) };
    let mut out = Vec::new();
    let mut taken = vec![false; total];
    let mut todo = vec![(ROOT, 0u32)];
    let mut count = 1u32;
    while let Some((record, id)) = todo.pop() {
        let mut own = folder(id, 0, String::new());
        let at = record as usize;
        for n in sorted.get(starts[at] as usize..starts[at + 1] as usize).unwrap_or(&[]).iter().flatten() {
            let r = n.record as usize;
            if n.record < FIRST_NORMAL || r >= total || flags[r] & USED == 0 || flags[r] & LINK != 0 { continue; }
            let name = || String::from_utf8_lossy(&parts[n.part as usize].text[n.at as usize..][..n.len as usize]).into_owned();
            let seen = std::mem::replace(&mut taken[r], true);
            if flags[r] & DIR != 0 {
                if seen { continue; }
                out.push(folder(count, id, name()));
                todo.push((n.record, count));
                count += 1;
                continue;
            }
            // Whole 512-byte units, like the other scanners. A file with several names counts once.
            let size = sizes[r] & !511;
            let share = if seen { 0 } else { size };
            if size < small { own.small.0 += share; own.small.1 += 1; } else { own.files.push((name(), share)); }
        }
        out.push(own);
    }
    (out, count as usize)
}
