use super::{CoreError, CoreResult, Path, PathBuf, RejectionCode};

pub(super) fn is_workspace_root_rel_path(rel_path: &str) -> bool {
    let trimmed = rel_path.trim();
    trimmed.is_empty() || trimmed == "."
}

pub(super) fn validate_workspace_root_dir(root: &Path) -> CoreResult<PathBuf> {
    if !root.is_absolute() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace root must be an absolute path",
        ));
    }
    acr_core::artifact_fs::reject_symlink_or_reparse_ancestors_existing(root)?;
    let meta = std::fs::symlink_metadata(root).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            CoreError::NotFound("workspace root directory".into())
        } else {
            CoreError::Storage(format!("could not inspect workspace root: {err}"))
        }
    })?;
    if acr_core::artifact_fs::is_symlink_or_reparse(&meta) {
        return Err(CoreError::rejected(
            RejectionCode::Forbidden,
            "workspace root cannot be a symlink or reparse point",
        ));
    }
    if !meta.is_dir() {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace root is not a directory",
        ));
    }
    let canonical = root.canonicalize().map_err(|err| {
        CoreError::rejected(
            RejectionCode::NotFound,
            format!("could not locate workspace root: {err}"),
        )
    })?;
    #[cfg(windows)]
    let normalized = {
        use std::path::{Component, Prefix};
        let normalized = acr_core::artifact_fs::normalize_windows_verbatim_prefix(&canonical)?;
        if !matches!(
            normalized.components().next(),
            Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_))
        ) {
            return Err(CoreError::rejected(
                RejectionCode::InvalidInput,
                "workspace root must be a local disk directory",
            ));
        }
        normalized
    };
    #[cfg(not(windows))]
    let normalized = canonical;
    let display = normalized.to_str().ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace root path is not Unicode",
        )
    })?;
    if display.trim().is_empty() || display.contains('\0') || display.chars().any(char::is_control)
    {
        return Err(CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace root path contains invalid characters",
        ));
    }
    Ok(normalized)
}

fn spawn_detached(command: &mut std::process::Command) -> std::io::Result<()> {
    let mut child = command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    #[cfg(unix)]
    {
        let _ = std::thread::Builder::new()
            .name("acr-workspace-launch-reaper".into())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    #[cfg(not(unix))]
    let _ = &mut child;
    Ok(())
}

#[cfg(windows)]
fn find_windows_exe_in_path(exe_name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        if !dir.is_absolute() {
            continue;
        }
        let candidate = dir.join(exe_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub(super) fn open_workspace_root_in_explorer(root: &Path) -> CoreResult<()> {
    #[cfg(windows)]
    let mut command = {
        let mut command = std::process::Command::new("explorer.exe");
        command.arg(root);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.arg(root);
        command
    };
    #[cfg(all(not(windows), not(target_os = "macos")))]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(root);
        command
    };
    spawn_detached(&mut command)
        .map_err(|err| CoreError::Storage(format!("could not open workspace folder: {err}")))?;
    Ok(())
}

#[cfg(windows)]
fn find_windows_editor_executables() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let base = PathBuf::from(local_app_data);
        for rel in [
            r"Programs\Microsoft VS Code\Code.exe",
            r"Programs\cursor\Cursor.exe",
            r"Programs\Windsurf\Windsurf.exe",
            r"Programs\Antigravity\Antigravity.exe",
            r"Programs\Zed\Zed.exe",
            r"Programs\VSCodium\VSCodium.exe",
        ] {
            let candidate = base.join(rel);
            if candidate.is_file() {
                candidates.push(candidate);
            }
        }
    }
    for env_key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(dir) = std::env::var_os(env_key) {
            let base = PathBuf::from(dir);
            for rel in [
                r"Microsoft VS Code\Code.exe",
                r"Sublime Text\sublime_text.exe",
                r"Sublime Text 3\sublime_text.exe",
                r"VSCodium\VSCodium.exe",
            ] {
                let candidate = base.join(rel);
                if candidate.is_file() {
                    candidates.push(candidate);
                }
            }
        }
    }
    if let Some(path_var) = std::env::var_os("PATH") {
        let dirs: Vec<PathBuf> = std::env::split_paths(&path_var).collect();
        for exe_name in [
            "code.exe",
            "cursor.exe",
            "windsurf.exe",
            "zed.exe",
            "codium.exe",
            "subl.exe",
        ] {
            for dir in &dirs {
                let candidate = dir.join(exe_name);
                if candidate.is_file() {
                    candidates.push(candidate);
                    break;
                }
            }
        }
    }
    candidates
}

#[cfg(target_os = "macos")]
fn find_macos_app(app_name: &str) -> Option<PathBuf> {
    let system_app = PathBuf::from("/Applications").join(app_name);
    if system_app.is_dir() {
        return Some(system_app);
    }
    let home = std::env::var_os("HOME")?;
    let user_app = PathBuf::from(home).join("Applications").join(app_name);
    user_app.is_dir().then_some(user_app)
}

#[cfg(unix)]
fn find_unix_exe_in_path(exe_name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(exe_name);
        if let Ok(meta) = std::fs::metadata(&candidate) {
            if meta.is_file() && (meta.permissions().mode() & 0o111 != 0) {
                return Some(candidate);
            }
        }
    }
    None
}

pub(super) fn open_workspace_root_in_editor(root: &Path) -> CoreResult<()> {
    #[cfg(windows)]
    {
        for exe in find_windows_editor_executables() {
            let mut command = std::process::Command::new(&exe);
            command.arg(root).current_dir(root);
            if spawn_detached(&mut command).is_ok() {
                return Ok(());
            }
        }
        open_workspace_root_in_explorer(root)
    }
    #[cfg(target_os = "macos")]
    {
        for app_name in [
            "Visual Studio Code.app",
            "Cursor.app",
            "Windsurf.app",
            "Antigravity.app",
            "Zed.app",
            "VSCodium.app",
            "Sublime Text.app",
        ] {
            if let Some(app_path) = find_macos_app(app_name) {
                let mut command = std::process::Command::new("/usr/bin/open");
                command.arg("-a").arg(&app_path).arg(root);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
        for exe_name in ["code", "cursor", "windsurf", "zed", "codium", "subl"] {
            if let Some(exe) = find_unix_exe_in_path(exe_name) {
                let mut command = std::process::Command::new(&exe);
                command.arg(root).current_dir(root);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
        open_workspace_root_in_explorer(root)
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        for exe_name in [
            "code", "cursor", "windsurf", "zed", "zeditor", "codium", "subl", "kate", "gedit",
        ] {
            if let Some(exe) = find_unix_exe_in_path(exe_name) {
                let mut command = std::process::Command::new(&exe);
                command.arg(root).current_dir(root);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
        open_workspace_root_in_explorer(root)
    }
}

pub(super) fn open_workspace_root_in_terminal(root: &Path) -> CoreResult<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // Windows Terminal treats `;` in arguments as a subcommand delimiter; skip it when the
        // folder name contains `;` and launch a resolved shell directly in `root` instead.
        if !root.to_string_lossy().contains(';') {
            if let Some(wt_exe) = find_windows_exe_in_path("wt.exe") {
                let mut wt = std::process::Command::new(&wt_exe);
                wt.arg("-d").arg(root);
                if spawn_detached(&mut wt).is_ok() {
                    return Ok(());
                }
            }
        }
        let cmd_exe = find_windows_exe_in_path("cmd.exe");
        for shell in ["pwsh.exe", "powershell.exe", "cmd.exe"] {
            if let (Some(cmd_exe), Some(shell_exe)) =
                (cmd_exe.as_ref(), find_windows_exe_in_path(shell))
            {
                let mut command = std::process::Command::new(cmd_exe);
                command
                    .args(["/d", "/c", "start", ""])
                    .arg(&shell_exe)
                    .current_dir(root)
                    .creation_flags(CREATE_NO_WINDOW);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
        open_workspace_root_in_explorer(root)
    }
    #[cfg(target_os = "macos")]
    {
        for app_name in ["iTerm.app", "Ghostty.app", "Warp.app"] {
            if let Some(app_path) = find_macos_app(app_name) {
                let mut command = std::process::Command::new("/usr/bin/open");
                command.arg("-a").arg(&app_path).arg(root);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
        let mut terminal = std::process::Command::new("/usr/bin/open");
        terminal.arg("-a").arg("Terminal").arg(root);
        if spawn_detached(&mut terminal).is_ok() {
            return Ok(());
        }
        open_workspace_root_in_explorer(root)
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        let candidates: &[(&str, &[&str])] = &[
            ("x-terminal-emulator", &[]),
            ("gnome-terminal", &["--working-directory"]),
            ("konsole", &["--workdir"]),
            ("xfce4-terminal", &["--working-directory"]),
            ("alacritty", &["--working-directory"]),
            ("kitty", &["--directory"]),
            ("wezterm", &["start", "--cwd"]),
            ("foot", &["--working-directory"]),
            ("tilix", &["--working-directory"]),
            ("xterm", &[]),
        ];
        for (exe_name, dir_args) in candidates {
            let Some(exe) = find_unix_exe_in_path(exe_name) else {
                continue;
            };
            let mut command = std::process::Command::new(&exe);
            command.current_dir(root);
            if !dir_args.is_empty() {
                command.args(*dir_args).arg(root);
            }
            if spawn_detached(&mut command).is_ok() {
                return Ok(());
            }
        }
        open_workspace_root_in_explorer(root)
    }
}
