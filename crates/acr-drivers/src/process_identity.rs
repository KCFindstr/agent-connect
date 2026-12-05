//! Recognising a process again after a restart of this app.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessState {
    /// No such process. Its number may be used again later.
    Gone,
    /// Running, with the moment it started.
    Running(String),
    /// The system did not say.
    Unknown,
}

#[cfg(windows)]
pub fn process_state(pid: u32) -> ProcessState {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_INVALID_PARAMETER, FILETIME, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE,
    };

    // SAFETY: plain calls with valid out pointers, and the handle is closed exactly once.
    unsafe {
        let handle = OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        );
        if handle.is_null() {
            return match GetLastError() {
                ERROR_INVALID_PARAMETER => ProcessState::Gone,
                _ => ProcessState::Unknown,
            };
        }
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        let waited = WaitForSingleObject(handle, 0);
        let timed = GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user);
        CloseHandle(handle);
        match waited {
            WAIT_OBJECT_0 => ProcessState::Gone,
            WAIT_TIMEOUT if timed != 0 => ProcessState::Running(
                (u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime))
                    .to_string(),
            ),
            _ => ProcessState::Unknown,
        }
    }
}

/// Only Windows ends every agent process together with this app, so nothing is concluded elsewhere.
#[cfg(not(windows))]
pub fn process_state(_pid: u32) -> ProcessState {
    ProcessState::Unknown
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn a_running_process_has_a_stable_start_and_an_ended_one_is_gone() {
        let own = process_state(std::process::id());
        assert!(matches!(own, ProcessState::Running(_)));
        assert_eq!(own, process_state(std::process::id()));

        let mut child = std::process::Command::new("cmd")
            .args(["/C", "exit 0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        // The handle is still open, so the number cannot have been used again.
        assert_eq!(process_state(pid), ProcessState::Gone);
    }
}
