//! Windows keeps sizes in the folder itself, so no file has to be opened one by one.
use crate::{Entry, Listing};
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::ptr::null_mut;

#[link(name = "kernel32")]
extern "system" {
    fn GetFileInformationByHandleEx(file: *mut c_void, class: i32, buf: *mut c_void, size: u32) -> i32;
    fn GetVolumeInformationByHandleW(file: *mut c_void, name: *mut u16, name_len: u32, serial: *mut u32,
        max_part: *mut u32, flags: *mut u32, system: *mut u16, system_len: u32) -> i32;
}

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

fn open(dir: &Path) -> io::Result<File> {
    OpenOptions::new().access_mode(FILE_LIST_DIRECTORY | SYNCHRONIZE).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(dir)
}

/// Only NTFS file numbers are known to be unique, so only there can they show repeated names.
fn is_ntfs(root: &Path) -> bool {
    let Ok(f) = open(root) else { return false };
    let mut system = [0u16; 32];
    let ok = unsafe { GetVolumeInformationByHandleW(f.as_raw_handle().cast(), null_mut(), 0, null_mut(), null_mut(), null_mut(), system.as_mut_ptr(), 32) };
    ok != 0 && std::ffi::OsStr::new("NTFS").encode_wide().chain([0]).eq(system[..5].iter().copied())
}

pub struct Lister { ntfs: bool, buf: Vec<u64> }

impl Lister {
    pub fn new(root: &Path, _devices: &[u64]) -> Self { Lister { ntfs: is_ntfs(root), buf: vec![0; BUFFER / 8] } }

    pub fn list(&mut self, dir: &Path, add: &mut dyn FnMut(Entry)) -> io::Result<Listing> {
        let file = open(dir)?;
        let mut first = true;
        loop {
            let ok = unsafe { GetFileInformationByHandleEx(file.as_raw_handle().cast(), FILE_ID_BOTH_DIRECTORY_INFO, self.buf.as_mut_ptr().cast(), BUFFER as u32) };
            if ok == 0 {
                let e = io::Error::last_os_error();
                return match e.raw_os_error() {
                    Some(ERROR_NO_MORE_FILES) => Ok(Listing::Done),
                    Some(ERROR_FILE_NOT_FOUND) if first => Ok(Listing::Done), // an empty disk
                    Some(ERROR_NOT_SUPPORTED | ERROR_INVALID_PARAMETER) if first => crate::list_plain(dir, add).map(|_| Listing::Done),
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
                let size = u64_at(48) & !511;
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
                    add(Entry { name: String::from_utf16_lossy(&wide), is_dir, size, key: (self.ntfs && !is_dir).then_some((0, id)) });
                }
                if next == 0 { break; }
            }
        }
    }
}
