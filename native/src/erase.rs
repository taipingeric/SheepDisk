//! Deletes a folder for good with many threads. Never follows a link and never enters another disk.
//!
//! Output, each item ends with a zero byte:
//!   `P` files done, space, path     progress
//!   `E` code, space, path           something that could not be deleted, and stays
//!   `D`                             finished
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed, Ordering::SeqCst};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

const FILES_PER_JOB: usize = 128;

struct Folder {
    path: PathBuf,
    parent: Option<Arc<Folder>>,
    /// Jobs and folders inside that are not finished. The listing itself counts as one.
    left: AtomicUsize,
    failed: AtomicBool,
}

enum Job { List(Arc<Folder>), Files(Arc<Folder>, Vec<OsString>) }

struct Eraser {
    jobs: Mutex<Vec<Job>>,
    wake: Condvar,
    finished: AtomicBool,
    files: AtomicU64,
    current: Mutex<PathBuf>,
    problems: Mutex<Vec<(String, PathBuf)>>,
    device: u64,
}

pub fn run(root: PathBuf, threads: usize) -> io::Result<()> {
    let device = system::device(&root)?;
    let e = Eraser {
        jobs: Mutex::new(vec![Job::List(folder(root.clone(), None))]), wake: Condvar::new(), finished: AtomicBool::new(false),
        files: AtomicU64::new(0), current: Mutex::new(root), problems: Mutex::new(vec![]), device,
    };
    let mut out = io::stdout();
    std::thread::scope(|scope| {
        for _ in 0..threads { scope.spawn(|| e.work()); }
        while !e.finished.load(SeqCst) {
            std::thread::sleep(Duration::from_millis(50));
            // When the app is gone, stop. The app goes on with the rest the next time it starts.
            if e.report(&mut out).is_err() { std::process::exit(1) }
        }
    });
    e.report(&mut out)?;
    out.write_all(b"D\0")?;
    out.flush()
}

fn folder(path: PathBuf, parent: Option<Arc<Folder>>) -> Arc<Folder> {
    Arc::new(Folder { path, parent, left: AtomicUsize::new(1), failed: AtomicBool::new(false) })
}

impl Eraser {
    fn report(&self, out: &mut impl Write) -> io::Result<()> {
        for (code, path) in std::mem::take(&mut *self.problems.lock().unwrap()) { write!(out, "E{code} {}\0", path.to_string_lossy())?; }
        write!(out, "P{} {}\0", self.files.load(Relaxed), self.current.lock().unwrap().to_string_lossy())?;
        out.flush()
    }

    fn work(&self) {
        loop {
            let job = {
                let mut jobs = self.jobs.lock().unwrap();
                loop {
                    if self.finished.load(SeqCst) { return; }
                    if let Some(j) = jobs.pop() { break j; }
                    jobs = self.wake.wait(jobs).unwrap();
                }
            };
            match job {
                Job::List(f) => self.list(f),
                Job::Files(f, names) => self.files(f, names),
            }
        }
    }

    fn add(&self, job: Job) {
        self.jobs.lock().unwrap().push(job);
        self.wake.notify_one();
    }

    fn problem(&self, f: &Folder, path: &Path, e: &io::Error) {
        if e.kind() == io::ErrorKind::NotFound { return; }
        f.failed.store(true, SeqCst);
        self.problems.lock().unwrap().push((system::code(e), path.to_owned()));
    }

    fn list(&self, f: Arc<Folder>) {
        if let Err(e) = self.try_list(&f) { self.problem(&f, &f.path, &e); }
        self.done(f);
    }

    fn try_list(&self, f: &Arc<Folder>) -> io::Result<()> {
        if system::device(&f.path)? != self.device { return Err(system::other_disk()); }
        let mut names = vec![];
        for entry in fs::read_dir(&f.path)? {
            let entry = entry?;
            let kind = entry.file_type()?;
            if kind.is_dir() {
                f.left.fetch_add(1, SeqCst);
                self.add(Job::List(folder(entry.path(), Some(f.clone()))));
            } else if kind.is_symlink() {
                match system::remove_link(&entry.path(), &kind) {
                    Ok(()) => { self.files.fetch_add(1, Relaxed); }
                    Err(e) => self.problem(f, &entry.path(), &e),
                }
            } else {
                names.push(entry.file_name());
                if names.len() == FILES_PER_JOB {
                    f.left.fetch_add(1, SeqCst);
                    self.add(Job::Files(f.clone(), std::mem::take(&mut names)));
                }
            }
        }
        if !names.is_empty() {
            f.left.fetch_add(1, SeqCst);
            self.files(f.clone(), names);
        }
        Ok(())
    }

    fn files(&self, f: Arc<Folder>, names: Vec<OsString>) {
        if let Some(name) = names.first() { *self.current.lock().unwrap() = f.path.join(name); }
        let dir = system::open_folder(&f.path).ok();
        for name in names {
            if let Err(e) = system::remove_file(dir.as_ref(), &f.path, &name) { self.problem(&f, &f.path.join(&name), &e); }
            self.files.fetch_add(1, Relaxed);
        }
        drop(dir);
        self.done(f);
    }

    /// Ends one job of a folder. After the last one the folder is empty and goes too.
    fn done(&self, mut f: Arc<Folder>) {
        while f.left.fetch_sub(1, SeqCst) == 1 {
            if !f.failed.load(SeqCst) {
                if let Err(e) = system::remove_folder(&f.path) { self.problem(&f, &f.path, &e); }
            }
            let Some(parent) = f.parent.clone() else {
                let _jobs = self.jobs.lock().unwrap(); // so that no thread misses the signal
                self.finished.store(true, SeqCst);
                self.wake.notify_all();
                return;
            };
            if f.failed.load(SeqCst) { parent.failed.store(true, SeqCst); }
            f = parent;
        }
    }
}

#[cfg(unix)]
mod system {
    use super::*;
    use std::ffi::{c_char, c_int, CString, OsStr};
    use std::os::fd::AsRawFd;
    use std::os::unix::{ffi::OsStrExt, fs::MetadataExt};

    extern "C" { fn unlinkat(dir: c_int, name: *const c_char, flags: c_int) -> c_int; }

    pub fn device(p: &Path) -> io::Result<u64> { fs::symlink_metadata(p).map(|m| m.dev()) }
    pub fn other_disk() -> io::Error { io::Error::from_raw_os_error(18) } // EXDEV
    pub fn open_folder(p: &Path) -> io::Result<File> { File::open(p) }
    pub fn remove_folder(p: &Path) -> io::Result<()> { fs::remove_dir(p) }
    pub fn remove_link(p: &Path, _kind: &fs::FileType) -> io::Result<()> { fs::remove_file(p) }

    pub fn remove_file(dir: Option<&File>, path: &Path, name: &OsStr) -> io::Result<()> {
        let Some(dir) = dir else { return fs::remove_file(path.join(name)) };
        let name = CString::new(name.as_bytes())?;
        if unsafe { unlinkat(dir.as_raw_fd(), name.as_ptr(), 0) } == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }

    pub fn code(e: &io::Error) -> String {
        match e.raw_os_error() {
            Some(1) => "EPERM".into(),
            Some(13) => "EACCES".into(),
            Some(16) => "EBUSY".into(),
            Some(18) => "EXDEV".into(),
            Some(39 | 66) => "ENOTEMPTY".into(),
            n => format!("E{}", n.unwrap_or(0)),
        }
    }
}

#[cfg(windows)]
mod system {
    use super::*;
    use std::ffi::{c_void, OsStr};
    use std::os::windows::{ffi::OsStrExt, fs::FileTypeExt, io::AsRawHandle};

    #[link(name = "kernel32")]
    extern "system" { fn SetFileInformationByHandle(file: *mut c_void, class: i32, info: *const c_void, size: u32) -> i32; }

    const DELETE: u32 = 0x1_0000;
    const NO_FOLDER_NO_LINK_BACKUP: u32 = 0x40 | 0x20_0000 | 0x4000;
    const FILE_DISPOSITION_INFO_EX: i32 = 21;
    const DELETE_NOW_EVEN_READ_ONLY: u32 = 0x1 | 0x2 | 0x10; // delete, POSIX semantics, ignore the read-only flag

    // Mounted disks show up as links here, so every real folder is on the same disk.
    pub fn device(p: &Path) -> io::Result<u64> { fs::symlink_metadata(p).map(|_| 0) }
    pub fn other_disk() -> io::Error { io::Error::from_raw_os_error(17) } // ERROR_NOT_SAME_DEVICE
    pub fn open_folder(p: &Path) -> io::Result<File> { crate::list::open(p) }
    pub fn remove_folder(p: &Path) -> io::Result<()> { with_read_only(p, |p| fs::remove_dir(p)) }

    pub fn remove_link(p: &Path, kind: &fs::FileType) -> io::Result<()> {
        // A disk can be mounted in a folder. Its link names a volume instead of a folder.
        let target = fs::read_link(p)?.to_string_lossy().to_lowercase();
        if ["\\\\?\\volume{", "\\??\\volume{", "volume{"].iter().any(|v| target.starts_with(v)) { return Err(other_disk()); }
        if kind.is_symlink_dir() { with_read_only(p, |p| fs::remove_dir(p)) } else { with_read_only(p, |p| fs::remove_file(p)) }
    }

    pub fn remove_file(dir: Option<&File>, path: &Path, name: &OsStr) -> io::Result<()> {
        let wide: Vec<u16> = name.encode_wide().collect();
        if let Some(f) = dir.and_then(|d| crate::list::open_nearby(d, &wide, DELETE, NO_FOLDER_NO_LINK_BACKUP)) {
            let flags = DELETE_NOW_EVEN_READ_ONLY;
            if unsafe { SetFileInformationByHandle(f.as_raw_handle().cast(), FILE_DISPOSITION_INFO_EX, (&raw const flags).cast(), 4) } != 0 { return Ok(()); }
        }
        // Other file systems and older Windows, and the way to a proper error.
        with_read_only(&path.join(name), |p| fs::remove_file(p))
    }

    /// Windows refuses to delete read-only items until the flag is cleared.
    fn with_read_only(p: &Path, remove: impl Fn(&Path) -> io::Result<()>) -> io::Result<()> {
        let Err(e) = remove(p) else { return Ok(()) };
        if e.kind() != io::ErrorKind::PermissionDenied { return Err(e); }
        let old = fs::symlink_metadata(p)?.permissions();
        if !old.readonly() || fs::symlink_metadata(p)?.file_type().is_symlink() { return Err(e); }
        let mut new = old.clone();
        #[allow(clippy::permissions_set_readonly_false)]
        new.set_readonly(false);
        fs::set_permissions(p, new)?;
        remove(p).inspect_err(|_| { let _ = fs::set_permissions(p, old); })
    }

    pub fn code(e: &io::Error) -> String {
        match e.raw_os_error() {
            Some(5) => "EPERM".into(),
            Some(32 | 33) => "EBUSY".into(),
            Some(17) => "EXDEV".into(),
            Some(145) => "ENOTEMPTY".into(),
            n => format!("E{}", n.unwrap_or(0)),
        }
    }
}
