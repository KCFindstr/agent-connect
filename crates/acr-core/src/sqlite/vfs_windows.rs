use std::ffi::{c_void, OsStr};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::IntoRawHandle;
use std::ptr;

use windows_sys::Win32::Foundation::{
    SetLastError, BOOL, ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, HANDLE, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, DeleteFileW, FileDispositionInfo, GetFileSize, SetEndOfFile,
    SetFileInformationByHandle, CREATE_NEW, FILE_DISPOSITION_INFO, OPEN_ALWAYS, OPEN_EXISTING,
};

use super::{active, install_syscall, Scope, Vfs};

pub(super) unsafe fn install(native: *mut Vfs) -> Result<(), String> {
    for (name, hook) in [
        (c"CreateFileW", open as *const ()),
        (c"DeleteFileW", unlink as *const ()),
        (c"GetFileSize", file_size as *const ()),
        (c"SetEndOfFile", truncate as *const ()),
        (c"CreateFileMappingW", map as *const ()),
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

fn path_matches(scope: &Scope<'_>, path: *const u16) -> bool {
    let Ok(expected) = scope.vfs.paths[scope.entry].to_str() else {
        return false;
    };
    // Compare until the first difference or the UTF-16 terminator.
    OsStr::new(expected)
        .encode_wide()
        .chain([0])
        .enumerate()
        .all(|(i, unit)| unsafe { *path.add(i) == unit })
}

unsafe extern "system" fn open(
    path: *const u16,
    access: u32,
    share: u32,
    security: *const SECURITY_ATTRIBUTES,
    disposition: u32,
    flags: u32,
    template: HANDLE,
) -> HANDLE {
    active(|scope| {
        let Some(scope) = scope else {
            return CreateFileW(path, access, share, security, disposition, flags, template);
        };
        if !path_matches(scope, path) || scope.denied.get() {
            scope.denied.set(true);
            SetLastError(ERROR_ACCESS_DENIED);
            return INVALID_HANDLE_VALUE;
        }
        let nt_disposition = match (scope.expected.get(), disposition) {
            (Some(_), OPEN_EXISTING | OPEN_ALWAYS) => 1, // FILE_OPEN
            (None, CREATE_NEW | OPEN_ALWAYS) => 2,       // FILE_CREATE
            (None, OPEN_EXISTING) => {
                SetLastError(ERROR_FILE_NOT_FOUND);
                return INVALID_HANDLE_VALUE;
            }
            _ => {
                scope.denied.set(true);
                SetLastError(ERROR_ACCESS_DENIED);
                return INVALID_HANDLE_VALUE;
            }
        };
        let source = &scope.vfs.source;
        let file = match source.open_windows_vfs_child(scope.name(), access, share, nt_disposition)
        {
            Ok(Some(file)) => file,
            Ok(None) => {
                scope.denied.set(scope.expected.get().is_some());
                SetLastError(ERROR_FILE_NOT_FOUND);
                return INVALID_HANDLE_VALUE;
            }
            Err(err) => {
                if err.kind() == std::io::ErrorKind::AlreadyExists {
                    scope.denied.set(true);
                }
                SetLastError(err.raw_os_error().unwrap_or(ERROR_ACCESS_DENIED as i32) as u32);
                return INVALID_HANDLE_VALUE;
            }
        };
        use std::os::windows::io::AsRawHandle;
        if !scope.verify_open(file.as_raw_handle() as isize) {
            drop(file);
            SetLastError(ERROR_ACCESS_DENIED);
            return INVALID_HANDLE_VALUE;
        }
        file.into_raw_handle().cast()
    })
}

unsafe extern "system" fn file_size(handle: HANDLE, high: *mut u32) -> u32 {
    if active(|scope| scope.is_none_or(|scope| scope.verify_shm_io(handle as isize))) {
        GetFileSize(handle, high)
    } else {
        SetLastError(ERROR_ACCESS_DENIED);
        u32::MAX
    }
}

unsafe extern "system" fn truncate(handle: HANDLE) -> BOOL {
    if active(|scope| scope.is_none_or(|scope| scope.verify_shm_io(handle as isize))) {
        SetEndOfFile(handle)
    } else {
        SetLastError(ERROR_ACCESS_DENIED);
        0
    }
}

unsafe extern "system" fn map(
    handle: HANDLE,
    attributes: *const SECURITY_ATTRIBUTES,
    protection: u32,
    size_high: u32,
    size_low: u32,
    name: *const u16,
) -> HANDLE {
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileMappingW(
            handle: HANDLE,
            attributes: *const SECURITY_ATTRIBUTES,
            protection: u32,
            size_high: u32,
            size_low: u32,
            name: *const u16,
        ) -> HANDLE;
    }
    if active(|scope| scope.is_none_or(|scope| scope.verify_shm_io(handle as isize))) {
        CreateFileMappingW(handle, attributes, protection, size_high, size_low, name)
    } else {
        SetLastError(ERROR_ACCESS_DENIED);
        ptr::null_mut()
    }
}

unsafe extern "system" fn unlink(path: *const u16) -> BOOL {
    active(|scope| {
        let Some(scope) = scope else {
            return DeleteFileW(path);
        };
        if !path_matches(scope, path) {
            scope.denied.set(true);
            SetLastError(ERROR_ACCESS_DENIED);
            return 0;
        }
        match scope.delete_entry(false) {
            Ok(true) => 1,
            Ok(false) => {
                SetLastError(ERROR_FILE_NOT_FOUND);
                0
            }
            Err(()) => {
                scope.denied.set(true);
                SetLastError(ERROR_ACCESS_DENIED);
                0
            }
        }
    })
}

pub(super) fn delete_entry(scope: &Scope<'_>, _sync: bool) -> Result<bool, ()> {
    use std::os::windows::io::AsRawHandle;
    let source = &scope.vfs.source;
    let current = source
        .child_file_identity_no_follow(scope.name())
        .map_err(|_| ())?;
    if current != scope.expected.get() {
        return Err(());
    }
    if current.is_none() {
        return Ok(false);
    }
    let file = source
        .open_windows_vfs_child(scope.name(), 0x0001_0000, 7, 1)
        .map_err(|_| ())?
        .ok_or(())?; // DELETE access; share read, write and delete.
    if !scope.verify(file.as_raw_handle() as isize) {
        return Err(());
    }
    let info = FILE_DISPOSITION_INFO { DeleteFile: 1 };
    let result = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle().cast(),
            FileDispositionInfo,
            ptr::addr_of!(info).cast::<c_void>(),
            std::mem::size_of_val(&info) as u32,
        )
    };
    if result == 0 {
        Err(())
    } else {
        Ok(true)
    }
}
