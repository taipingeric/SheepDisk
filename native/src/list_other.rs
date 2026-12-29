use crate::Entry;
use std::fs::File;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub fn prepare(_root: &mut PathBuf) {}

pub struct Lister { devices: Vec<u64> }

impl Lister {
    pub fn new(_root: &Path, devices: &[u64]) -> Self { Lister { devices: devices.to_vec() } }

    pub fn open(&self, dir: &Path, _parent: Option<&File>) -> io::Result<Option<File>> {
        let file = File::open(dir)?;
        Ok((self.devices.is_empty() || self.devices.contains(&file.metadata()?.dev())).then_some(file))
    }

    pub fn list(&mut self, _dir: &File, path: &Path, add: &mut dyn FnMut(Entry)) -> io::Result<()> {
        crate::list_plain(path, add)
    }
}

/// Reading the file table needs Windows. Elsewhere a disk image can stand in for the disk, for tests.
pub fn open_disk(root: &Path) -> Option<File> {
    root.is_file().then(|| File::open(root).ok()).flatten()
}

pub fn open_pipe(_name: &Path) -> io::Result<File> { Err(io::ErrorKind::Unsupported.into()) }

pub fn has_table(_root: &Path) -> bool { false }
