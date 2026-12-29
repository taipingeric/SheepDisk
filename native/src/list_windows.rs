//! Windows keeps sizes in the folder itself, so no file has to be opened one by one.
use crate::Entry;
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandleEx(file: *mut c_void, class: i32, buf: *mut c_void, size: u32) -> i32;
    fn GetVolumeInformationByHandleW(file: *mut c_void, name: *mut u16, name_len: u32, serial: *mut u32,
        max_part: *mut u32, flags: *mut u32, system: *mut u16, system_len: u32) -> i32;
}

#[repr(C)]
struct UnicodeString { length: u16, capacity: u16, text: *const u16 }

#[repr(C)]
struct ObjectAttributes { length: u32, root: *mut c_void, name: *const UnicodeString, attributes: u32, security: *const c_void, quality: *const c_void }

#[link(name = "ntdll")]
extern "system" {
    /// Opens a name inside an open folder, which the usual functions cannot do.
    fn NtOpenFile(file: *mut *mut c_void, access: u32, object: *const ObjectAttributes, status: *mut [usize; 2], share: u32, options: u32) -> i32;
}

const FILE_READ_ATTRIBUTES: u32 = 0x80;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const SHARE_ALL: u32 = 0x7;
const WAIT_DIRECTORY_BACKUP: u32 = 0x20 | 0x1 | 0x4000; // synchronous, only folders, backup semantics
const FILE_STANDARD_INFO: i32 = 1;
const ATTRIBUTES_IN_THE_CLOUD: u32 = 0x1000 | 0x4_0000 | 0x40_0000; // offline, recall on open, recall on access
const FILE_LIST_DIRECTORY: u32 = 0x1;
const SYNCHRONIZE: u32 = 0x0010_0000;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000; // needed to open a folder
const FILE_ID_BOTH_DIRECTORY_INFO: i32 = 10;
const ERROR_FILE_NOT_FOUND: i32 = 2;
const ERROR_NO_MORE_FILES: i32 = 18;
const ERROR_NOT_SUPPORTED: i32 = 50;
const ERROR_INVALID_PARAMETER: i32 = 87;
const ATTRIBUTE_DIRECTORY: u32 = 0x10;
const ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const TAG_STANDS_FOR_ANOTHER_NAME: u32 = 0x2000_0000; // links and mounted disks, but not OneDrive items
const BUFFER: usize = 256 * 1024;

/// Turns the root into the `\\?\` form, which has no length limit and leaves odd names alone.
pub fn prepare(root: &mut PathBuf) {
    let s = root.to_string_lossy().into_owned();
    if s.starts_with(r"\\?\") || s.starts_with(r"\\.\") { return; }
    *root = match s.strip_prefix(r"\\") {
        Some(share) => format!(r"\\?\UNC\{share}").into(),
        None => format!(r"\\?\{s}").into(),
    };
}

fn disk_name(root: &Path) -> Option<String> {
    let text = root.to_str()?.strip_prefix(r"\\?\")?;
    let letter = text.strip_suffix(r":\").filter(|l| l.len() == 1 && l.as_bytes()[0].is_ascii_alphabetic())?;
    Some(format!(r"\\.\{letter}:"))
}

/// Whether `root` is a whole disk that has a file table.
pub fn has_table(root: &Path) -> bool { disk_name(root).is_some() && is_ntfs(root) }

/// The whole disk for reading, if `root` is one and Windows allows it.
pub fn open_disk(root: &Path) -> Option<File> {
    let name = disk_name(root)?;
    let disk = File::open(&name).ok()?;
    // Recent changes may only be in memory. This writes them out and nothing else.
    if let Ok(f) = OpenOptions::new().read(true).write(true).open(&name) { let _ = f.sync_all(); }
    Some(disk)
}

pub fn open_pipe(name: &Path) -> io::Result<File> {
    const SECURITY_IDENTIFICATION: u32 = 0x1_0000; // the other side must not act with our rights
    OpenOptions::new().write(true).security_qos_flags(SECURITY_IDENTIFICATION).open(name)
}

pub fn open(dir: &Path) -> io::Result<File> {
    OpenOptions::new().access_mode(FILE_LIST_DIRECTORY | SYNCHRONIZE).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(dir)
}

/// Only NTFS file numbers are known to be unique, so only there can they show repeated names.
fn is_ntfs(root: &Path) -> bool {
    let Ok(f) = open(root) else { return false };
    let mut system = [0u16; 32];
    let ok = unsafe { GetVolumeInformationByHandleW(f.as_raw_handle().cast(), null_mut(), 0, null_mut(), null_mut(), null_mut(), system.as_mut_ptr(), 32) };
    ok != 0 && std::ffi::OsStr::new("NTFS").encode_wide().chain([0]).eq(system[..5].iter().copied())
}

pub fn open_nearby(parent: &File, name: &[u16], access: u32, options: u32) -> Option<File> {
    let bytes = u16::try_from(name.len() * 2).ok()?;
    let name = UnicodeString { length: bytes, capacity: bytes, text: name.as_ptr() };
    let object = ObjectAttributes {
        length: std::mem::size_of::<ObjectAttributes>() as u32, root: parent.as_raw_handle().cast(), name: &name,
        attributes: 0, security: std::ptr::null(), quality: std::ptr::null(),
    };
    let mut handle = null_mut();
    let mut status = [0usize; 2];
    let r = unsafe { NtOpenFile(&mut handle, access, &object, &mut status, SHARE_ALL, options) };
    (r >= 0).then(|| unsafe { File::from_raw_handle(handle.cast()) })
}

/// Asks the file itself for the space it uses.
fn size_of_file(path: &Path) -> Option<u64> {
    let f = OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).open(path).ok()?;
    let mut info = [0u64; 3]; // begins with the allocated size
    let ok = unsafe { GetFileInformationByHandleEx(f.as_raw_handle().cast(), FILE_STANDARD_INFO, info.as_mut_ptr().cast(), 24) };
    (ok != 0).then_some(info[0])
}

pub struct Lister { ntfs: bool, buf: Vec<u64> }

impl Lister {
    pub fn new(root: &Path, _devices: &[u64]) -> Self { Lister { ntfs: is_ntfs(root), buf: vec![0; BUFFER / 8] } }

    pub fn open(&self, dir: &Path, parent: Option<&File>) -> io::Result<Option<File>> {
        let nearby = parent.zip(dir.file_name()).and_then(|(p, name)| open_nearby(p, &name.encode_wide().collect::<Vec<_>>(), FILE_LIST_DIRECTORY | SYNCHRONIZE, WAIT_DIRECTORY_BACKUP));
        // Mounted disks show up as links here, so they were left out already.
        Ok(Some(match nearby { Some(f) => f, None => open(dir)? }))
    }

    pub fn list(&mut self, file: &File, path: &Path, add: &mut dyn FnMut(Entry)) -> io::Result<()> {
        let mut first = true;
        loop {
            let ok = unsafe { GetFileInformationByHandleEx(file.as_raw_handle().cast(), FILE_ID_BOTH_DIRECTORY_INFO, self.buf.as_mut_ptr().cast(), BUFFER as u32) };
            if ok == 0 {
                let e = io::Error::last_os_error();
                return match e.raw_os_error() {
                    Some(ERROR_NO_MORE_FILES) => Ok(()),
                    Some(ERROR_FILE_NOT_FOUND) if first => Ok(()), // an empty disk
                    Some(ERROR_NOT_SUPPORTED | ERROR_INVALID_PARAMETER) if first => crate::list_plain(path, add),
                    _ => Err(e),
                };
            }
            first = false;
            let data = unsafe { std::slice::from_raw_parts(self.buf.as_ptr().cast::<u8>(), BUFFER) };
            let mut at = 0;
            loop {
                // Offsets of FILE_ID_BOTH_DIR_INFO.
                let u32_at = |o: usize| u32::from_le_bytes(data[at + o..at + o + 4].try_into().unwrap());
                let u64_at = |o: usize| u64::from_le_bytes(data[at + o..at + o + 8].try_into().unwrap());
                let next = u32_at(0) as usize;
                // Tiny files live inside the file table and use no space of their own. Whole 512-byte
                // units hide them, and match what the JavaScript scanner counts.
                let mut size = u64_at(48) & !511;
                let length = u64_at(40);
                let attributes = u32_at(56);
                let name_length = u32_at(60) as usize;
                let tag = u32_at(64); // the extended attribute size, or the tag of a reparse point
                let id = u64_at(96);
                let wide: Vec<u16> = data[at + 104..at + 104 + name_length].chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
                at += next;
                let is_dots = wide == [46] || wide == [46, 46];
                let is_link = attributes & ATTRIBUTE_REPARSE_POINT != 0 && tag & TAG_STANDS_FOR_ANOTHER_NAME != 0;
                if !is_dots && !is_link {
                    let is_dir = attributes & ATTRIBUTE_DIRECTORY != 0;
                    let name = String::from_utf16_lossy(&wide);
                    // The folder gives 0 for files that Windows compressed with its newer method.
                    if !is_dir && size == 0 && length >= 1024 && attributes & ATTRIBUTES_IN_THE_CLOUD == 0 {
                        size = size_of_file(&path.join(&name)).map_or(0, |s| s & !511);
                    }
                    add(Entry { name, is_dir, size, key: (self.ntfs && !is_dir).then_some((0, id)) });
                }
                if next == 0 { break; }
            }
        }
    }
}
