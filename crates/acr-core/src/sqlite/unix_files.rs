use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::File;
use std::ops::Deref;
use std::os::fd::AsRawFd;
use std::sync::{LazyLock, Mutex, MutexGuard};

use crate::artifact_fs::{file_identity_from_raw_fd, FileIdentity};
use crate::error::{CoreError, CoreResult, RejectionCode};

#[derive(Default)]
struct ActiveFile {
    users: usize,
    pending_close: Vec<File>,
}

type Registry = HashMap<FileIdentity, ActiveFile>;

static ACTIVE: LazyLock<Mutex<Registry>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn active() -> MutexGuard<'static, Registry> {
    ACTIVE.lock().unwrap_or_else(|err| err.into_inner())
}

/// Owned by the VFS pin, which each pager retains through its native xClose.
#[derive(Default)]
pub(super) struct ActiveSqliteFiles(Mutex<Vec<FileIdentity>>);

impl ActiveSqliteFiles {
    pub(super) fn track(&self, id: FileIdentity) {
        let mut ids = self.0.lock().unwrap_or_else(|err| err.into_inner());
        if !ids.contains(&id) {
            active().entry(id).or_default().users += 1;
            ids.push(id);
        }
    }
}

impl Drop for ActiveSqliteFiles {
    fn drop(&mut self) {
        let mut registry = active();
        for id in self.0.get_mut().unwrap_or_else(|err| err.into_inner()) {
            let entry = registry
                .get_mut(id)
                .expect("registered SQLite file identity");
            entry.users -= 1;
            if entry.users == 0 {
                // Close deferred descriptors before another pager can register this inode.
                registry.remove(id);
            }
        }
    }
}

/// POSIX locks are process-wide: closing any descriptor for the inode drops them.
/// Serialize direct opens and closes with VFS registration, and defer a close if
/// a pager has registered the inode since the open (or a rename won the open race).
pub(crate) struct DirectSqliteFile {
    file: Option<File>,
    id: FileIdentity,
}

impl DirectSqliteFile {
    pub(crate) fn open(
        name: &OsStr,
        expected: Option<FileIdentity>,
        open: impl FnOnce() -> CoreResult<Option<File>>,
    ) -> CoreResult<Option<Self>> {
        let conflict = || {
            CoreError::rejected(
                RejectionCode::Conflict,
                format!(
                    "cannot open `{}` directly while SQLite has it open in this process",
                    name.to_string_lossy()
                ),
            )
        };
        let mut registry = active();
        if expected.is_some_and(|id| registry.contains_key(&id)) {
            return Err(conflict());
        }
        let Some(file) = open()? else {
            return Ok(None);
        };
        let id = file_identity_from_raw_fd(file.as_raw_fd()).map_err(|err| {
            CoreError::Storage(format!(
                "failed stating `{}`: {err}",
                name.to_string_lossy()
            ))
        })?;
        if let Some(entry) = registry.get_mut(&id) {
            entry.pending_close.push(file);
            return Err(conflict());
        }
        Ok(Some(Self {
            file: Some(file),
            id,
        }))
    }
}

impl Deref for DirectSqliteFile {
    type Target = File;

    fn deref(&self) -> &File {
        self.file.as_ref().expect("direct SQLite file is open")
    }
}

impl Drop for DirectSqliteFile {
    fn drop(&mut self) {
        let mut registry = active();
        close_or_defer(&mut registry, Some(self.id), self.file.take().unwrap());
    }
}

pub(super) fn retire_vfs_descriptor(file: File) {
    let mut registry = active();
    let id = file_identity_from_raw_fd(file.as_raw_fd()).ok();
    close_or_defer(&mut registry, id, file);
}

/// Creates a fresh Unix SQLite file and closes (or defers closing) the creation descriptor
/// while holding the active-file registry lock so a concurrent same-process pager cannot
/// register the newly visible inode and acquire POSIX locks before `close()` completes.
pub(crate) fn create_closed_under_registry(
    open: impl FnOnce() -> CoreResult<Option<File>>,
) -> CoreResult<()> {
    let mut registry = active();
    let Some(file) = open()? else {
        return Ok(());
    };
    let id = file_identity_from_raw_fd(file.as_raw_fd()).ok();
    close_or_defer(&mut registry, id, file);
    Ok(())
}

fn close_or_defer(registry: &mut Registry, id: Option<FileIdentity>, file: File) {
    if let Some(entry) = id.and_then(|id| registry.get_mut(&id)) {
        entry.pending_close.push(file);
    } else {
        drop(file);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_closed_under_registry_defers_close_for_tracked_inode() {
        let dir =
            std::env::temp_dir().join(format!("acr-unix-files-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("tracked.sqlite");
        let existing = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        let id = file_identity_from_raw_fd(existing.as_raw_fd()).unwrap();
        let tracked = ActiveSqliteFiles::default();
        tracked.track(id);

        create_closed_under_registry(|| Ok(Some(std::fs::File::open(&path).unwrap()))).unwrap();
        {
            let registry = active();
            assert_eq!(registry.get(&id).unwrap().pending_close.len(), 1);
        }

        drop(tracked);
        {
            let registry = active();
            assert!(!registry.contains_key(&id));
        }
        drop(existing);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
