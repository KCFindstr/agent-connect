//! The signed-in user's home directory, from the operating system account record. Environment
//! variables are never used: a repository or a parent process could set them.

use std::path::{Path, PathBuf};

#[cfg(windows)]
pub fn os_home_dir() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::Security::TOKEN_QUERY;
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    use windows_sys::Win32::UI::Shell::GetUserProfileDirectoryW;

    let mut token: HANDLE = std::ptr::null_mut();
    // SAFETY: both calls receive valid out pointers, and the token is closed exactly once.
    let path = unsafe {
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let mut buffer = vec![0u16; 1024];
        let mut length = buffer.len() as u32;
        let ok = GetUserProfileDirectoryW(token, buffer.as_mut_ptr(), &mut length);
        CloseHandle(token);
        if ok == 0 {
            return None;
        }
        let end = buffer.iter().position(|unit| *unit == 0)?;
        PathBuf::from(std::ffi::OsString::from_wide(&buffer[..end]))
    };
    path.is_absolute().then_some(path)
}

#[cfg(unix)]
pub fn os_home_dir() -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;

    let mut record: libc::passwd = unsafe { std::mem::zeroed() };
    let mut buffer = vec![0 as libc::c_char; 16 * 1024];
    let mut found: *mut libc::passwd = std::ptr::null_mut();
    // SAFETY: every pointer is valid for the call and the buffer outlives the copied path.
    let path = unsafe {
        let status = libc::getpwuid_r(
            libc::geteuid(),
            &mut record,
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut found,
        );
        if status != 0 || found.is_null() || record.pw_dir.is_null() {
            return None;
        }
        let bytes = std::ffi::CStr::from_ptr(record.pw_dir).to_bytes();
        PathBuf::from(std::ffi::OsStr::from_bytes(bytes))
    };
    path.is_absolute().then_some(path)
}

#[cfg(not(any(windows, unix)))]
pub fn os_home_dir() -> Option<PathBuf> {
    None
}

/// Whether two existing paths name the same directory. Links are resolved first, and Windows paths
/// are compared without case.
pub fn same_directory(first: &Path, second: &Path) -> bool {
    let (Ok(first), Ok(second)) = (std::fs::canonicalize(first), std::fs::canonicalize(second))
    else {
        return false;
    };
    if cfg!(windows) {
        first.to_string_lossy().to_lowercase() == second.to_string_lossy().to_lowercase()
    } else {
        first == second
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_comes_from_the_account_and_exists() {
        let home = os_home_dir().expect("the test account has a profile directory");
        assert!(home.is_absolute() && home.is_dir());
        assert!(same_directory(&home, &home));
        assert!(!same_directory(&home, home.parent().unwrap()));
    }
}
