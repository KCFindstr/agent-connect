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

#[cfg(target_os = "linux")]
pub fn process_state(pid: u32) -> ProcessState {
    let path = format!("/proc/{pid}/stat");
    let raw = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return ProcessState::Gone,
        Err(err) if err.raw_os_error() == Some(libc::ESRCH) => return ProcessState::Gone,
        Err(_) => return ProcessState::Unknown,
    };
    parse_linux_proc_stat(&raw)
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_proc_stat(raw: &str) -> ProcessState {
    // Field 2 (`comm`) is wrapped in parentheses and may contain spaces or nested parentheses;
    // anchoring at the LAST `)` skips `pid (comm)` unambiguously per `proc(5)`.
    let Some(close_paren) = raw.rfind(')') else {
        return ProcessState::Unknown;
    };
    let rest = raw[close_paren + 1..].trim_start();
    let mut fields = rest.split_whitespace();
    let Some(state) = fields.next() else {
        return ProcessState::Unknown;
    };
    // Zombie (`Z`) or dead (`X`/`x`) processes are no longer executing user code.
    if matches!(state, "Z" | "X" | "x") {
        return ProcessState::Gone;
    }
    // After `state` (field 3), `starttime` is field 22 (19th token after `state`, 0-based index 18).
    let Some(starttime) = fields.nth(18) else {
        return ProcessState::Unknown;
    };
    if starttime.parse::<u64>().is_err() {
        return ProcessState::Unknown;
    }
    ProcessState::Running(starttime.to_owned())
}

#[cfg(target_os = "macos")]
pub fn process_state(pid: u32) -> ProcessState {
    use std::ffi::c_void;
    use std::mem::size_of;

    const SZOMB: u32 = 5;

    extern "C" {
        fn proc_pidinfo(
            pid: libc::c_int,
            flavor: libc::c_int,
            arg: u64,
            buffer: *mut c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
    }

    let Ok(pid_i32) = libc::c_int::try_from(pid) else {
        return ProcessState::Gone;
    };
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let expected = size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let written = unsafe {
        proc_pidinfo(
            pid_i32,
            libc::PROC_PIDTBSDINFO,
            0,
            (&mut info as *mut libc::proc_bsdinfo).cast::<c_void>(),
            expected,
        )
    };
    if written <= 0 {
        let err = std::io::Error::last_os_error();
        return if err.raw_os_error() == Some(libc::ESRCH) {
            ProcessState::Gone
        } else {
            ProcessState::Unknown
        };
    }
    if written < expected {
        return ProcessState::Unknown;
    }
    if info.pbi_status == SZOMB {
        return ProcessState::Gone;
    }
    ProcessState::Running(format!(
        "{}.{:06}",
        info.pbi_start_tvsec, info.pbi_start_tvusec
    ))
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn process_state(_pid: u32) -> ProcessState {
    ProcessState::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linux_proc_stat_parser_handles_parens_in_comm_and_zombies() {
        let running = "4242 (node (v22)) S 1 4242 4242 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654321 1024 10";
        assert_eq!(
            parse_linux_proc_stat(running),
            ProcessState::Running("987654321".to_string())
        );

        let zombie = "4242 (defunct) Z 1 4242 4242 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654321 1024 10";
        assert_eq!(parse_linux_proc_stat(zombie), ProcessState::Gone);
    }

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn a_running_process_has_a_stable_start_and_an_ended_one_is_gone() {
        let own = process_state(std::process::id());
        assert!(matches!(own, ProcessState::Running(_)));
        assert_eq!(own, process_state(std::process::id()));

        #[cfg(windows)]
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "exit 0"])
            .spawn()
            .unwrap();
        #[cfg(not(windows))]
        let mut child = std::process::Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let pid = child.id();
        child.wait().unwrap();
        assert_eq!(process_state(pid), ProcessState::Gone);
    }
}
