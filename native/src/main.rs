//! Fast folder scanner for SheepDisk. Prints the finished tree in a compact binary form.
//!
//! Usage: sheepscan ROOT --small BYTES --threads N [--skip PATH]... [--device N]...
//!                  [--method auto|table|folders] [--pipe NAME]
//!        sheepscan --erase FOLDER THREADS    (deletes it for good, see erase.rs)
//!        sheepscan --can-read-table ROOT    (exit code 0: yes, 1: only as administrator, 2: never)
//!
//! `auto` reads the file table of a whole NTFS disk when Windows allows it, which takes an
//! administrator. In every other case it opens the folders one by one.
//!
//! Output, little endian. Progress frames, then the tree, then `E`:
//!   `M` the file table is being used
//!   `P` f64 bytes, f64 files, f64 denied, u32 length, path
//!   `T` nodes in pre-order: u8 kind (0 folder, 1 file, 2 small files, 3 unreadable folder),
//!       u16 length, name, f64 size, f64 files, and for folders u32 number of children

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs::File;
use std::hash::{BuildHasherDefault, Hasher};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering::Relaxed, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

#[cfg_attr(target_os = "macos", path = "list_mac.rs")]
#[cfg_attr(windows, path = "list_windows.rs")]
#[cfg_attr(not(any(target_os = "macos", windows)), path = "list_other.rs")]
mod list;
mod erase;
mod table;

pub struct Entry {
    pub name: String,
    pub is_dir: bool,
    /// Space in use on the disk.
    pub size: u64,
    /// Set when the file may have several names, so that it is counted once.
    pub key: Option<(u64, u64)>,
}

/// Listing with plain system calls, for file systems without the fast one.
#[allow(dead_code)]
pub fn list_plain(dir: &Path, add: &mut dyn FnMut(Entry)) -> io::Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        // Does not follow links.
        let Ok(m) = e.metadata() else { continue };
        if m.file_type().is_symlink() { continue; }
        #[cfg(unix)]
        let (size, key) = {
            use std::os::unix::fs::MetadataExt;
            (m.blocks() * 512, (m.nlink() > 1).then(|| (m.dev(), m.ino())))
        };
        #[cfg(not(unix))]
        let (size, key) = (m.len(), None);
        add(Entry { name: e.file_name().to_string_lossy().into_owned(), is_dir: m.is_dir(), size, key });
    }
    Ok(())
}

/// `parent` is the open parent folder. Opening a folder from there saves looking up the whole path.
struct Job { id: u32, path: PathBuf, parent: Option<Arc<File>> }

/// What one folder holds. A child folder always has a higher id than its parent.
struct Folder {
    id: u32,
    parent: u32,
    name: String,
    denied: bool,
    skipped: bool,
    files: Vec<(String, u64)>,
    small: (u64, u64), // size, count
}

#[derive(PartialEq)]
enum Method { Auto, Table, Folders }

struct Options { method: Method, pipe: Option<PathBuf>, root: PathBuf, small: u64, threads: usize, skip: Vec<PathBuf>, devices: Vec<u64> }

/// File numbers are already well spread, so one multiplication is enough.
#[derive(Default)]
struct Quick(u64);
impl Hasher for Quick {
    fn finish(&self) -> u64 { self.0 }
    fn write(&mut self, bytes: &[u8]) { for b in bytes { self.write_u64(*b as u64); } }
    fn write_u64(&mut self, v: u64) {
        let x = (self.0.rotate_left(23) ^ v).wrapping_mul(0x9E37_79B9_7F4A_7C15);
        self.0 = x ^ (x >> 32);
    }
}
type Seen = Mutex<HashSet<(u64, u64), BuildHasherDefault<Quick>>>;

#[derive(Default)]
struct Counters { bytes: AtomicU64, files: AtomicU64, denied: AtomicU64, want_path: AtomicBool, current: Mutex<String> }

struct Shared {
    options: Options,
    queue: Mutex<Vec<Job>>,
    wake: Condvar,
    waiting: AtomicUsize,
    pending: AtomicUsize, // folders found but not finished
    next_id: AtomicU32,
    seen: Vec<Seen>,
    counters: Counters,
    results: Mutex<Vec<Vec<Folder>>>,
}

impl Shared {
    fn first_name(&self, key: (u64, u64)) -> bool {
        let shard = (key.1 ^ (key.1 >> 7)) as usize % self.seen.len();
        self.seen[shard].lock().unwrap().insert(key)
    }

    fn take(&self, local: &mut Vec<Job>) -> Option<Job> {
        if let Some(j) = local.pop() { return Some(j); }
        let mut queue = self.queue.lock().unwrap();
        loop {
            if !queue.is_empty() {
                // Leave some for the others.
                let n = (queue.len() / self.options.threads).clamp(1, 64);
                let at = queue.len() - n;
                local.extend(queue.drain(at..));
                return local.pop();
            }
            if self.pending.load(SeqCst) == 0 { return None; }
            self.waiting.fetch_add(1, SeqCst);
            // The time limit covers a wake-up that comes just before the wait.
            queue = self.wake.wait_timeout(queue, Duration::from_millis(2)).unwrap().0;
            self.waiting.fetch_sub(1, SeqCst);
        }
    }

    fn work(&self) {
        let mut local: Vec<Job> = Vec::new();
        let mut done: Vec<Folder> = Vec::new();
        let mut lister = list::Lister::new(&self.options.root, &self.options.devices);
        while let Some(job) = self.take(&mut local) {
            if self.counters.want_path.swap(false, Relaxed) {
                *self.counters.current.lock().unwrap() = job.path.to_string_lossy().into_owned();
            }
            let mut f = Folder { id: job.id, parent: 0, name: String::new(), denied: false, skipped: false, files: vec![], small: (0, 0) };
            let (mut bytes, mut files) = (0, 0);
            let mut found: Vec<Folder> = Vec::new();
            // `None` means that another disk or a network share is mounted here.
            let opened = lister.open(&job.path, job.parent.as_deref()).map(|f| f.map(Arc::new));
            let folder = opened.as_ref().ok().cloned().flatten();
            let mut add = |e: Entry| {
                if e.is_dir {
                    let path = job.path.join(&e.name);
                    if self.options.skip.contains(&path) { return; }
                    let id = self.next_id.fetch_add(1, Relaxed);
                    self.pending.fetch_add(1, SeqCst);
                    local.push(Job { id, path, parent: folder.clone() });
                    found.push(Folder { id, parent: job.id, name: e.name, denied: false, skipped: false, files: vec![], small: (0, 0) });
                    return;
                }
                let own = if e.key.map_or(true, |k| self.first_name(k)) { e.size } else { 0 };
                bytes += own;
                files += 1;
                if e.size < self.options.small { f.small.0 += own; f.small.1 += 1; } else { f.files.push((e.name, own)); }
            };
            let r = match &opened {
                Ok(Some(dir)) => lister.list(dir, &job.path, &mut add).map(|_| true),
                Ok(None) => Ok(false),
                Err(e) => Err(io::Error::from(e.kind())),
            };
            match r {
                Ok(true) => {}
                Ok(false) => f.skipped = true,
                // A folder that vanished during the scan is not a permission problem.
                Err(e) if e.kind() == io::ErrorKind::NotFound => {}
                Err(_) => { f.denied = true; self.counters.denied.fetch_add(1, Relaxed); }
            }
            self.counters.bytes.fetch_add(bytes, Relaxed);
            self.counters.files.fetch_add(files, Relaxed);
            // Each folder gives two records: one from its parent with the name, one with its contents.
            done.append(&mut found);
            done.push(f);
            if self.pending.fetch_sub(1, SeqCst) == 1 { self.wake.notify_all(); }
            if local.len() > 1 && self.waiting.load(SeqCst) > 0 {
                let half = local.len() / 2;
                self.queue.lock().unwrap().extend(local.drain(..half));
                self.wake.notify_all();
            }
        }
        self.results.lock().unwrap().push(done);
    }

}

impl Counters {
    fn report(&self, out: &mut impl Write) -> io::Result<()> {
        out.write_all(b"P")?;
        for v in [&self.bytes, &self.files, &self.denied] { out.write_all(&(v.load(Relaxed) as f64).to_le_bytes())?; }
        let path = self.current.lock().unwrap().clone();
        out.write_all(&(path.len() as u32).to_le_bytes())?;
        out.write_all(path.as_bytes())?;
        self.want_path.store(true, Relaxed);
        out.flush()
    }
}

#[derive(Default)]
struct Node { parent: u32, name: String, denied: bool, skipped: bool, files: Vec<(String, u64)>, small: (u64, u64), dirs: Vec<u32>, size: u64, count: u64 }

fn build(results: Vec<Vec<Folder>>, len: usize) -> Vec<Node> {
    let mut nodes: Vec<Node> = Vec::new();
    nodes.resize_with(len, Node::default);
    for f in results.into_iter().flatten() {
        let n = &mut nodes[f.id as usize];
        if !f.name.is_empty() { n.parent = f.parent; n.name = f.name; continue; }
        n.denied = f.denied;
        n.skipped = f.skipped;
        n.files = f.files;
        n.small = f.small;
    }
    for i in (0..len).rev() {
        let n = &mut nodes[i];
        n.size += n.small.0 + n.files.iter().map(|f| f.1).sum::<u64>();
        n.count += n.small.1 + n.files.len() as u64;
        if i == 0 || n.skipped { continue; }
        let (parent, size, count) = (n.parent as usize, n.size, n.count);
        nodes[parent].size += size;
        nodes[parent].count += count;
        nodes[parent].dirs.push(i as u32);
    }
    nodes
}

fn write_tree(nodes: &[Node], out: &mut impl Write) -> io::Result<()> {
    enum Item<'a> { Dir(u32), File(&'a (String, u64)), Small(u64, u64) }
    fn head(out: &mut impl Write, kind: u8, name: &str, size: u64, count: u64) -> io::Result<()> {
        out.write_all(&[kind])?;
        out.write_all(&(name.len() as u16).to_le_bytes())?;
        out.write_all(name.as_bytes())?;
        out.write_all(&(size as f64).to_le_bytes())?;
        out.write_all(&(count as f64).to_le_bytes())
    }
    out.write_all(b"T")?;
    // An own stack, because folders can be nested deeper than the thread's stack allows.
    let mut todo = vec![Item::Dir(0)];
    while let Some(item) = todo.pop() {
        match item {
            Item::File((name, size)) => head(out, 1, name, *size, 1)?,
            Item::Small(size, count) => head(out, 2, "", size, count)?,
            Item::Dir(i) => {
                let n = &nodes[i as usize];
                head(out, if n.denied { 3 } else { 0 }, &n.name, n.size, n.count)?;
                let mut kids: Vec<(u64, Item)> = n.dirs.iter().map(|&d| (nodes[d as usize].size, Item::Dir(d))).collect();
                kids.extend(n.files.iter().map(|f| (f.1, Item::File(f))));
                if n.small.1 > 0 { kids.push((n.small.0, Item::Small(n.small.0, n.small.1))); }
                out.write_all(&(kids.len() as u32).to_le_bytes())?;
                kids.sort_by_key(|k| k.0); // smallest first: the stack hands them out in reverse
                todo.extend(kids.into_iter().map(|k| k.1));
            }
        }
    }
    out.write_all(b"E")?;
    out.flush()
}

fn options() -> Option<Options> {
    let mut args = std::env::args_os().skip(1);
    let mut o = Options { root: args.next()?.into(), small: 65536, threads: 8, skip: vec![], devices: vec![], method: Method::Auto, pipe: None };
    let number = |v: OsString| v.to_str()?.parse::<u64>().ok();
    while let Some(name) = args.next() {
        let value = args.next()?;
        match name.to_str()? {
            "--small" => o.small = number(value)?,
            "--threads" => o.threads = number(value)?.clamp(1, 64) as usize,
            "--method" => o.method = match value.to_str()? { "auto" => Method::Auto, "table" => Method::Table, "folders" => Method::Folders, _ => return None },
            // Started as administrator it must not write anywhere else. On a Mac it can only connect to a socket, never open a file.
            "--pipe" => o.pipe = Some(value.to_str().filter(|v| cfg!(unix) || v.starts_with(r"\\.\pipe\sheepdisk-"))?.into()),
            "--skip" => o.skip.push(value.into()),
            "--device" => o.devices.push(number(value)?),
            _ => return None,
        }
    }
    Some(o)
}

/// Runs `work` on another thread and reports the progress until it is done.
fn watch<T: Send>(counters: &Counters, out: &mut impl Write, work: impl FnOnce() -> T + Send) -> T {
    std::thread::scope(|scope| {
        let worker = scope.spawn(work);
        let mut ticks = 0;
        while !worker.is_finished() {
            std::thread::sleep(Duration::from_millis(5));
            ticks += 1;
            if ticks % 20 == 0 { or_quit(counters.report(out)); }
        }
        worker.join().unwrap()
    })
}

/// A write fails when the app is gone. Then there is nobody to scan for.
fn or_quit(r: io::Result<()>) { if r.is_err() { std::process::exit(1) } }

/// Opens every folder. Returns what they hold and how many there are.
fn read_folders(options: Options, out: &mut impl Write) -> (Vec<Vec<Folder>>, usize, Counters) {
    let threads = options.threads;
    let s = Shared {
        queue: Mutex::new(vec![Job { id: 0, path: options.root.clone(), parent: None }]),
        options,
        wake: Condvar::new(),
        waiting: AtomicUsize::new(0),
        pending: AtomicUsize::new(1),
        next_id: AtomicU32::new(1),
        seen: (0..64).map(|_| Seen::default()).collect(),
        counters: Counters { want_path: AtomicBool::new(true), ..Default::default() },
        results: Mutex::new(Vec::new()),
    };
    watch(&s.counters, out, || std::thread::scope(|scope| { for _ in 0..threads { scope.spawn(|| s.work()); } }));
    (s.results.into_inner().unwrap(), s.next_id.into_inner() as usize, s.counters)
}

fn main() {
    let clock = std::time::Instant::now();
    let timing = std::env::var_os("SHEEPSCAN_TIMING").is_some();
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    if first.as_ref().is_some_and(|a| a == "--erase") {
        let (Some(root), Some(threads), None) = (args.next(), args.next().and_then(|n| n.to_str()?.parse::<usize>().ok()), args.next()) else { std::process::exit(2) };
        let mut root = PathBuf::from(root);
        list::prepare(&mut root);
        std::process::exit(erase::run(root, threads.clamp(1, 64)).map_or(1, |_| 0));
    }
    if first.is_some_and(|a| a == "--can-read-table") {
        let mut root = PathBuf::from(args.next().unwrap_or_default());
        list::prepare(&mut root);
        std::process::exit(if list::open_disk(&root).is_some() { 0 } else if list::has_table(&root) { 1 } else { 2 });
    }
    let Some(mut options) = options() else {
        eprintln!("wrong arguments, see native/src/main.rs");
        std::process::exit(2);
    };
    list::prepare(&mut options.root);
    for path in &mut options.skip { list::prepare(path); }
    let target: Box<dyn Write> = match &options.pipe {
        None => Box::new(io::stdout()),
        Some(p) => match list::open_pipe(p) { Ok(f) => Box::new(f), Err(_) => std::process::exit(1) },
    };
    let mut out = BufWriter::with_capacity(1 << 18, target);

    let mut found = None;
    if options.method != Method::Folders {
        if let Some(mut disk) = list::open_disk(&options.root) {
            or_quit(out.write_all(b"M"));
            let counters = Counters::default();
            let threads = options.threads.min(8);
            match watch(&counters, &mut out, || table::read(&mut disk, options.small, threads, &counters)) {
                Ok((folders, len)) => found = Some((vec![folders], len, counters)),
                Err(e) => if timing { eprintln!("file table: {e}") },
            }
        }
        if found.is_none() && options.method == Method::Table { std::process::exit(3); }
    }
    let by_table = found.is_some();
    let (folders, len, counters) = found.unwrap_or_else(|| read_folders(options, &mut out));
    or_quit(counters.report(&mut out));
    let scanned = clock.elapsed();
    let nodes = build(folders, len);
    let built = clock.elapsed();
    or_quit(write_tree(&nodes, &mut out));
    if timing { eprintln!("{} folders {len}, scanned {scanned:?}, built {built:?}, written {:?}", if by_table { "table" } else { "walk" }, clock.elapsed()); }
    // Freeing millions of small blocks one by one would only cost time.
    std::process::exit(0);
}
