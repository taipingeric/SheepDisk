use crate::{Entry, Listing};
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

pub fn prepare(_root: &mut PathBuf) {}

pub struct Lister { devices: Vec<u64> }

impl Lister {
    pub fn new(_root: &Path, devices: &[u64]) -> Self { Lister { devices: devices.to_vec() } }

    pub fn list(&mut self, dir: &Path, add: &mut dyn FnMut(Entry)) -> io::Result<Listing> {
        if !self.devices.is_empty() && !self.devices.contains(&std::fs::metadata(dir)?.dev()) { return Ok(Listing::OtherDisk); }
        crate::list_plain(dir, add)?;
        Ok(Listing::Done)
    }
}
