//! `getattrlistbulk` returns names, sizes and link counts of many files with one system call.
use crate::Entry;
use std::ffi::{c_char, c_void, CString};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

#[repr(C)]
struct AttrList { count: u16, reserved: u16, common: u32, vol: u32, dir: u32, file: u32, fork: u32 }

extern "C" {
    fn getattrlistbulk(fd: i32, list: *const AttrList, buf: *mut c_void, size: usize, options: u64) -> i32;
    fn openat(fd: i32, path: *const c_char, flags: i32, ...) -> i32;
    fn getrlimit(what: i32, limit: *mut [u64; 2]) -> i32;
    fn setrlimit(what: i32, limit: *const [u64; 2]) -> i32;
    fn setiopolicy_np(kind: i32, scope: i32, policy: i32) -> i32;
}

const NAME: u32 = 0x1;
const DEVICE: u32 = 0x2;
const TYPE: u32 = 0x8;
const FILE_ID: u32 = 0x0200_0000;
const ERROR: u32 = 0x2000_0000;
const RETURNED: u32 = 0x8000_0000;
const LINKS: u32 = 0x1;
const ALLOCATED: u32 = 0x4;
const TYPE_DIR: u32 = 2;
const TYPE_LINK: u32 = 5;
const EDEADLK: i32 = 11;
const OPEN_FOLDER: i32 = 0x0110_0000; // O_DIRECTORY | O_CLOEXEC, for reading
const BUFFER: usize = 256 * 1024;

pub fn prepare(_root: &mut PathBuf) {
    // Looking into an iCloud folder must not download it: type 3 = dataless files, 0 = process, 1 = off.
    unsafe { setiopolicy_np(3, 0, 1); }
    // Apps may hold only 256 open files by default. Parent folders stay open, so allow more.
    const OPEN_FILES: i32 = 8;
    let mut limit = [0u64; 2];
    unsafe {
        if getrlimit(OPEN_FILES, &mut limit) == 0 && limit[0] < 10240 {
            limit[0] = limit[1].min(10240);
            setrlimit(OPEN_FILES, &limit);
        }
    }
}

pub struct Lister { devices: Vec<u64>, buf: Vec<u64> }

struct Reader<'a> { data: &'a [u8], at: usize }
impl Reader<'_> {
    fn u32(&mut self) -> u32 { let v = u32::from_ne_bytes(self.data[self.at..self.at + 4].try_into().unwrap()); self.at += 4; v }
    fn u64(&mut self) -> u64 { let v = u64::from_ne_bytes(self.data[self.at..self.at + 8].try_into().unwrap()); self.at += 8; v }
}

impl Lister {
    pub fn new(_root: &Path, devices: &[u64]) -> Self { Lister { devices: devices.to_vec(), buf: vec![0; BUFFER / 8] } }

    pub fn open(&self, dir: &Path, parent: Option<&File>) -> io::Result<Option<File>> {
        let nearby = parent.zip(dir.file_name()).and_then(|(parent, name)| {
            let name = CString::new(name.as_bytes()).ok()?;
            let fd = unsafe { openat(parent.as_raw_fd(), name.as_ptr(), OPEN_FOLDER) };
            (fd >= 0).then(|| unsafe { File::from_raw_fd(fd) })
        });
        let file = match nearby { Some(f) => f, None => File::open(dir)? };
        Ok((self.devices.is_empty() || self.devices.contains(&file.metadata()?.dev())).then_some(file))
    }

    pub fn list(&mut self, file: &File, path: &Path, add: &mut dyn FnMut(Entry)) -> io::Result<()> {
        let wanted = AttrList { count: 5, reserved: 0, common: RETURNED | ERROR | NAME | DEVICE | TYPE | FILE_ID, vol: 0, dir: 0, file: LINKS | ALLOCATED, fork: 0 };
        let mut first = true;
        loop {
            let n = unsafe { getattrlistbulk(file.as_raw_fd(), &wanted, self.buf.as_mut_ptr().cast(), BUFFER, 0) };
            if n == 0 { return Ok(()); }
            if n < 0 {
                let e = io::Error::last_os_error();
                if e.raw_os_error() == Some(EDEADLK) { return Ok(()); } // only in the cloud
                if !first || e.kind() == io::ErrorKind::PermissionDenied { return Err(e); }
                return crate::list_plain(path, add);
            }
            first = false;
            let data = unsafe { std::slice::from_raw_parts(self.buf.as_ptr().cast::<u8>(), BUFFER) };
            let mut start = 0;
            for _ in 0..n {
                let mut r = Reader { data, at: start };
                let length = r.u32() as usize;
                let (common, _vol, _dir, attrs, _fork) = (r.u32(), r.u32(), r.u32(), r.u32(), r.u32());
                // Values come in the order of their bits, except that the error comes first.
                let failed = common & ERROR != 0 && r.u32() != 0;
                let mut name = String::new();
                if common & NAME != 0 {
                    let base = r.at;
                    let offset = r.u32() as i32;
                    let size = r.u32() as usize; // includes the closing zero
                    let from = (base as i64 + offset as i64) as usize;
                    name = String::from_utf8_lossy(&data[from..from + size.saturating_sub(1)]).into_owned();
                }
                let device = if common & DEVICE != 0 { r.u32() as u64 } else { 0 };
                let kind = if common & TYPE != 0 { r.u32() } else { 0 };
                let id = if common & FILE_ID != 0 { r.u64() } else { 0 };
                let links = if attrs & LINKS != 0 { r.u32() } else { 1 };
                let size = if attrs & ALLOCATED != 0 { r.u64() } else { 0 };
                start += length;
                if failed || name.is_empty() || kind == TYPE_LINK { continue; }
                add(Entry { name, is_dir: kind == TYPE_DIR, size, key: (links > 1).then_some((device, id)) });
            }
        }
    }
}

/// Reading the file table needs Windows. Elsewhere a disk image can stand in for the disk, for tests.
pub fn open_disk(root: &Path) -> Option<File> {
    root.is_file().then(|| File::open(root).ok()).flatten()
}

/// The app listens on a socket, because a scanner with other rights cannot share its output.
pub fn open_pipe(name: &Path) -> io::Result<File> {
    std::os::unix::net::UnixStream::connect(name).map(|s| File::from(std::os::fd::OwnedFd::from(s)))
}

pub fn has_table(_root: &Path) -> bool { false }
