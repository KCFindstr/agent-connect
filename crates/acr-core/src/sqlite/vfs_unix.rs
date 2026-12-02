use std::ffi::{c_int, c_void, CStr};
use std::fs::File;
use std::io;
use std::os::fd::FromRawFd;
use std::os::unix::ffi::OsStrExt;

use crate::sqlite::unix_files::retire_vfs_descriptor;

use super::{active, install_syscall, Scope, Vfs};

pub(super) unsafe fn install(native: *mut Vfs) -> Result<(), String> {
    for (name, hook) in [
        (c"open", open as *const ()),
        (c"unlink", unlink as *const ()),
        (c"fstat", fstat as *const ()),
        (c"ftruncate", truncate as *const ()),
        (c"mmap", map as *const ()),
    ] {
        install_syscall(
            native,
            name,
            Some(std::mem::transmute::<*const (), unsafe extern "C" fn()>(
                hook,
            )),
        )?;
    }
    Ok(())
}

fn set_errno(value: c_int) {
    unsafe {
        #[cfg(any(target_os = "linux", target_os = "hurd", target_os = "dragonfly"))]
        let errno = libc::__errno_location();
        #[cfg(any(target_os = "android", target_os = "netbsd", target_os = "openbsd"))]
        let errno = libc::__errno();
        #[cfg(any(target_vendor = "apple", target_os = "freebsd"))]
        let errno = libc::__error();
        *errno = value;
    }
}

unsafe extern "C" fn open(path: *const libc::c_char, flags: c_int, mode: libc::mode_t) -> c_int {
    active(|scope| {
        let Some(scope) = scope else {
            return libc::open(path, flags, mode);
        };
        if CStr::from_ptr(path) != scope.vfs.paths[scope.entry].as_c_str()
            || scope.denied.get()
            || flags & libc::O_TRUNC != 0
        {
            scope.denied.set(true);
            set_errno(libc::EACCES);
            return -1;
        }
        let flags = if scope.expected.get().is_some() {
            if flags & libc::O_EXCL != 0 {
                scope.denied.set(true);
                set_errno(libc::EEXIST);
                return -1;
            }
            flags & !libc::O_CREAT
        } else if flags & libc::O_CREAT != 0 {
            flags | libc::O_EXCL
        } else {
            set_errno(libc::ENOENT);
            return -1;
        };
        let name = child_name(scope);
        let fd = libc::openat(
            scope.vfs.source.parent_fd(),
            name.as_ptr(),
            flags | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC,
            mode,
        );
        if fd < 0 {
            let err = io::Error::last_os_error().raw_os_error();
            if matches!(err, Some(libc::ELOOP | libc::EEXIST))
                || (err == Some(libc::ENOENT) && scope.expected.get().is_some())
            {
                scope.denied.set(true);
            }
            return fd;
        }
        if !scope.verify_open(fd as isize) {
            retire_vfs_descriptor(File::from_raw_fd(fd));
            set_errno(libc::EACCES);
            return -1;
        }
        // SQLite reserves descriptors 0 through 2.
        if fd < 3 {
            let usable = libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3);
            let error = io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            retire_vfs_descriptor(File::from_raw_fd(fd));
            if usable < 0 {
                set_errno(error);
            }
            return usable;
        }
        fd
    })
}

fn child_name(scope: &Scope<'_>) -> std::ffi::CString {
    // PinnedDbSource validates these basenames when it samples them.
    std::ffi::CString::new(scope.name().as_bytes()).expect("verified child basename")
}

unsafe extern "C" fn fstat(fd: c_int, stat: *mut libc::stat) -> c_int {
    if active(|scope| scope.is_none_or(|scope| scope.verify_shm_io(fd as isize))) {
        libc::fstat(fd, stat)
    } else {
        set_errno(libc::EACCES);
        -1
    }
}

unsafe extern "C" fn truncate(fd: c_int, size: libc::off_t) -> c_int {
    if active(|scope| scope.is_none_or(|scope| scope.verify_shm_io(fd as isize))) {
        libc::ftruncate(fd, size)
    } else {
        set_errno(libc::EACCES);
        -1
    }
}

unsafe extern "C" fn map(
    address: *mut c_void,
    len: usize,
    protection: c_int,
    flags: c_int,
    fd: c_int,
    offset: libc::off_t,
) -> *mut c_void {
    if active(|scope| scope.is_none_or(|scope| scope.verify_shm_io(fd as isize))) {
        libc::mmap(address, len, protection, flags, fd, offset)
    } else {
        set_errno(libc::EACCES);
        libc::MAP_FAILED
    }
}

unsafe extern "C" fn unlink(path: *const libc::c_char) -> c_int {
    active(|scope| {
        let Some(scope) = scope else {
            return libc::unlink(path);
        };
        if CStr::from_ptr(path) != scope.vfs.paths[scope.entry].as_c_str() {
            scope.denied.set(true);
            set_errno(libc::EACCES);
            return -1;
        }
        match scope.delete_entry(false) {
            Ok(true) => 0,
            Ok(false) => {
                set_errno(libc::ENOENT);
                -1
            }
            Err(()) => {
                scope.denied.set(true);
                set_errno(libc::EACCES);
                -1
            }
        }
    })
}

pub(super) fn delete_entry(scope: &Scope<'_>, sync: bool) -> Result<bool, ()> {
    let source = &scope.vfs.source;
    let parent = source.parent_fd();
    let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::fstat(parent, stat.as_mut_ptr()) } != 0 {
        return Err(());
    }
    let stat = unsafe { stat.assume_init() };
    // The identity check and unlinkat are separate syscalls. Only trust a parent
    // where an unprivileged peer cannot replace the entry between them.
    if stat.st_uid != unsafe { libc::geteuid() } || stat.st_mode & 0o022 != 0 {
        set_errno(libc::EACCES);
        return Err(());
    }
    let current = source
        .child_file_identity_no_follow(scope.name())
        .map_err(|_| ())?;
    if current != scope.expected.get() {
        return Err(());
    }
    let Some(_) = current else {
        return Ok(false);
    };
    let name = child_name(scope);
    // unlinkat removes only this directory entry and never follows its final component.
    if unsafe { libc::unlinkat(parent, name.as_ptr(), 0) } != 0 {
        return Err(());
    }
    if sync && unsafe { libc::fsync(parent) } != 0 {
        return Err(());
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    use super::super::{GuardedVfs, VfsMode};
    use super::*;
    use crate::artifact_fs::PinnedDbSource;

    #[test]
    fn unlink_refuses_a_parent_writable_by_peers() {
        let dir = std::env::temp_dir().join(format!("acr-unlink-parent-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let db = dir.join("guild.sqlite");
        let wal = dir.join("guild.sqlite-wal");
        fs::write(&db, []).unwrap();
        fs::write(&wal, b"wal").unwrap();
        let pinned = PinnedDbSource::pin(&db).unwrap();
        let guard = GuardedVfs::register(&pinned, VfsMode::Reader, None).unwrap();
        let scope = Scope::new(&guard, 1, None).unwrap();

        for mode in [0o720, 0o702] {
            fs::set_permissions(&dir, fs::Permissions::from_mode(mode)).unwrap();
            assert_eq!(delete_entry(&scope, false), Err(()));
            assert_eq!(
                io::Error::last_os_error().raw_os_error(),
                Some(libc::EACCES)
            );
            assert_eq!(fs::read(&wal).unwrap(), b"wal");
        }
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(delete_entry(&scope, false), Ok(true));
        assert!(!wal.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
