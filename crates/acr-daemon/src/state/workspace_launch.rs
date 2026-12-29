use super::{ContainedEntryKind, CoreError, CoreResult, Path, PathBuf, RejectionCode};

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

/// True when `path`'s file name or extension is on the shared default-app allowlist
/// (`workspaceOpenFormats.json`), which leaves out executables and runnable scripts.
pub(super) fn is_default_app_open_allowed(path: &Path) -> CoreResult<bool> {
    #[derive(serde::Deserialize)]
    struct OpenFormats<'a> {
        #[serde(borrow)]
        extensions: Vec<&'a str>,
        #[serde(borrow)]
        filenames: Vec<&'a str>,
    }
    let supported: OpenFormats<'_> = serde_json::from_str(include_str!(
        "../../../../packages/shared-types/src/workspaceOpenFormats.json"
    ))?;
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .map(str::to_ascii_lowercase);
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase);
    Ok(filename
        .as_deref()
        .is_some_and(|name| supported.filenames.contains(&name))
        || extension
            .as_deref()
            .is_some_and(|ext| supported.extensions.contains(&ext)))
}

/// Case-insensitive extensions that macOS LaunchServices treats as executable or installable
/// package bundles when passed directly to `/usr/bin/open <path>`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MACOS_PACKAGE_BUNDLE_EXTENSIONS: &[&str] = &[
    "app",
    "bundle",
    "framework",
    "pkg",
    "mpkg",
    "prefpane",
    "plugin",
    "kext",
    "xpc",
    "qlgenerator",
    "saver",
    "wdgt",
    "workflow",
    "action",
    "scptd",
];

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn is_macos_package_bundle(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .is_some_and(|ext| MACOS_PACKAGE_BUNDLE_EXTENSIONS.contains(&ext.as_str()))
}

/// Builds the `/usr/bin/open` arguments for macOS reveal operations.
/// Package bundles (`.app`, `.pkg`, etc.) are revealed with `-R` so Finder selects them without
/// launching them; ordinary directories open via `-a Finder` so LaunchServices never executes a
/// bundle.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn macos_reveal_open_args(
    path: &Path,
    kind: ContainedEntryKind,
) -> Vec<std::ffi::OsString> {
    if kind == ContainedEntryKind::Directory && !is_macos_package_bundle(path) {
        vec![
            std::ffi::OsString::from("-a"),
            std::ffi::OsString::from("Finder"),
            path.as_os_str().to_os_string(),
        ]
    } else {
        vec![
            std::ffi::OsString::from("-R"),
            path.as_os_str().to_os_string(),
        ]
    }
}

/// OS file manager command for a resolved workspace path: a folder opens itself, while a file (or
/// macOS package bundle) is selected inside its parent folder without executing it.
pub(super) fn workspace_reveal_command(
    path: &Path,
    kind: ContainedEntryKind,
) -> CoreResult<std::process::Command> {
    #[cfg(target_os = "macos")]
    {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.args(macos_reveal_open_args(path, kind));
        return Ok(command);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if kind == ContainedEntryKind::Directory {
            #[cfg(windows)]
            let command = {
                use std::os::windows::process::CommandExt;
                let mut command = std::process::Command::new("explorer.exe");
                command.raw_arg(windows_explorer_open_dir_raw_arg(path)?);
                command
            };
            #[cfg(not(windows))]
            let command = {
                let mut command = std::process::Command::new("xdg-open");
                command.arg(path);
                command
            };
            return Ok(command);
        }
        #[cfg(windows)]
        let command = {
            use std::os::windows::process::CommandExt;
            let raw_select = super::windows_explorer_select_raw_arg(&path.to_string_lossy())?;
            let mut command = std::process::Command::new("explorer.exe");
            command.raw_arg(raw_select);
            command
        };
        #[cfg(not(windows))]
        let command = {
            let parent = path
                .parent()
                .ok_or_else(|| CoreError::NotFound("workspace parent directory".into()))?;
            let mut command = std::process::Command::new("xdg-open");
            command.arg(parent);
            command
        };
        Ok(command)
    }
}

pub(super) fn reveal_workspace_path(path: &Path, kind: ContainedEntryKind) -> CoreResult<()> {
    spawn_detached(&mut workspace_reveal_command(path, kind)?)
        .map_err(|err| CoreError::Storage(format!("could not open workspace path: {err}")))
}

/// Explorer's argument for opening the folder `path` itself, quoted so commas in folder names
/// (`src\a,b`) are not read as argument separators. Pass it with `raw_arg`.
#[cfg(windows)]
pub(super) fn windows_explorer_open_dir_raw_arg(path: &Path) -> CoreResult<String> {
    let path = path.to_str().ok_or_else(|| {
        CoreError::rejected(
            RejectionCode::InvalidInput,
            "workspace path cannot be revealed in Explorer",
        )
    })?;
    super::windows_explorer_quoted_path(path)
}

pub(super) fn open_workspace_root_in_explorer(root: &Path) -> CoreResult<()> {
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new("explorer.exe");
        command.raw_arg(windows_explorer_open_dir_raw_arg(root)?);
        command
    };
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("/usr/bin/open");
        command.args(macos_reveal_open_args(root, ContainedEntryKind::Directory));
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

#[derive(Debug, Clone, Default)]
pub(super) struct WorkspaceLaunchPreferences {
    pub editor: String,
    pub editor_command: String,
    pub terminal: String,
    pub terminal_command: String,
}

impl WorkspaceLaunchPreferences {
    pub(super) fn from_settings(settings: &acr_core::settings::GuildSettings) -> Self {
        Self {
            editor: settings.effective_str("open.editor", None),
            editor_command: settings.effective_str("open.editorCommand", None),
            terminal: settings.effective_str("open.terminal", None),
            terminal_command: settings.effective_str("open.terminalCommand", None),
        }
    }
}

/// Splits a user-configured local command template into `(program, args)` respecting single/double
/// quotes without passing anything through a shell interpreter.
pub(super) fn split_custom_command(raw: &str) -> Option<(String, Vec<String>)> {
    if raw.contains('\0') || raw.contains('\n') || raw.contains('\r') {
        return None;
    }
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for ch in raw.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !current.is_empty() {
                    tokens.push(std::mem::take(&mut current));
                }
            }
            None => current.push(ch),
        }
    }
    if quote.is_some() {
        return None;
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    let mut iter = tokens.into_iter();
    let program = iter.next()?;
    if program.trim().is_empty() {
        return None;
    }
    Some((program, iter.collect()))
}

fn try_spawn_custom_command(template: &str, root: &Path, append_root_if_no_placeholder: bool) -> bool {
    let Some((program, args)) = split_custom_command(template) else {
        return false;
    };
    let mut command = std::process::Command::new(&program);
    command.current_dir(root);
    let mut used_placeholder = false;
    for arg in args {
        if arg == "{path}" {
            command.arg(root);
            used_placeholder = true;
        } else if arg.contains("{path}") {
            command.arg(arg.replace("{path}", &root.to_string_lossy()));
            used_placeholder = true;
        } else {
            command.arg(arg);
        }
    }
    if append_root_if_no_placeholder && !used_placeholder {
        command.arg(root);
    }
    spawn_detached(&mut command).is_ok()
}

pub(super) fn open_workspace_root_in_editor_with_prefs(
    root: &Path,
    prefs: &WorkspaceLaunchPreferences,
) -> CoreResult<()> {
    let editor_pref = prefs.editor.trim().to_ascii_lowercase();
    if editor_pref == "custom"
        && !prefs.editor_command.trim().is_empty()
        && try_spawn_custom_command(&prefs.editor_command, root, true)
    {
        return Ok(());
    }
    #[cfg(windows)]
    {
        let mut exes = find_windows_editor_executables();
        if matches!(editor_pref.as_str(), "vscode" | "cursor" | "zed") {
            let needle = match editor_pref.as_str() {
                "vscode" => "code.exe",
                "cursor" => "cursor.exe",
                "zed" => "zed.exe",
                _ => "",
            };
            exes.sort_by_key(|p| {
                let matches = p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case(needle));
                !matches
            });
        }
        for exe in exes {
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
        let preferred_app = match editor_pref.as_str() {
            "vscode" => Some("Visual Studio Code.app"),
            "cursor" => Some("Cursor.app"),
            "zed" => Some("Zed.app"),
            _ => None,
        };
        if let Some(app_name) = preferred_app {
            if let Some(app_path) = find_macos_app(app_name) {
                let mut command = std::process::Command::new("/usr/bin/open");
                command.arg("-a").arg(&app_path).arg(root);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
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
        let preferred_exe = match editor_pref.as_str() {
            "vscode" => Some("code"),
            "cursor" => Some("cursor"),
            "zed" => Some("zed"),
            _ => None,
        };
        if let Some(exe_name) = preferred_exe {
            if let Some(exe) = find_unix_exe_in_path(exe_name) {
                let mut command = std::process::Command::new(&exe);
                command.arg(root).current_dir(root);
                if spawn_detached(&mut command).is_ok() {
                    return Ok(());
                }
            }
        }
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

pub(super) fn open_workspace_root_in_terminal_with_prefs(
    root: &Path,
    prefs: &WorkspaceLaunchPreferences,
) -> CoreResult<()> {
    let term_pref = prefs.terminal.trim().to_ascii_lowercase();
    if term_pref == "custom"
        && !prefs.terminal_command.trim().is_empty()
        && try_spawn_custom_command(&prefs.terminal_command, root, false)
    {
        return Ok(());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        // Windows Terminal treats `;` in arguments as a subcommand delimiter; skip it when the
        // folder name contains `;` and launch a resolved shell directly in `root` instead.
        if term_pref != "powershell" && !root.to_string_lossy().contains(';') {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn args_of(command: &std::process::Command) -> Vec<String> {
        command
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn split_custom_command_handles_quotes_and_rejects_unclosed() {
        assert_eq!(
            split_custom_command("\"C:\\Program Files\\Code\\Code.exe\" --reuse-window {path}"),
            Some((
                r"C:\Program Files\Code\Code.exe".to_owned(),
                vec!["--reuse-window".to_owned(), "{path}".to_owned()]
            ))
        );
        assert_eq!(split_custom_command("  \"unclosed"), None);
        assert_eq!(split_custom_command("bad\nline"), None);
    }

    #[test]
    fn reveal_opens_folders_themselves_and_selects_files_in_their_parent() {
        #[cfg(windows)]
        let (dir, file) = (r"C:\work space\repo\src", r"C:\work space\repo\src\main.rs");
        #[cfg(not(windows))]
        let (dir, file) = ("/work space/repo/src", "/work space/repo/src/main.rs");

        let folder = workspace_reveal_command(Path::new(dir), ContainedEntryKind::Directory).unwrap();
        #[cfg(windows)]
        assert_eq!(args_of(&folder), vec![format!("\"{dir}\"")], "a folder opens as itself, never `/select`");
        #[cfg(all(not(windows), not(target_os = "macos")))]
        assert_eq!(args_of(&folder), vec![dir.to_owned()], "a folder opens as itself, never `/select`");
        let selected = workspace_reveal_command(Path::new(file), ContainedEntryKind::File).unwrap();

        #[cfg(windows)]
        {
            assert_eq!(folder.get_program(), "explorer.exe");
            assert_eq!(selected.get_program(), "explorer.exe");
            assert_eq!(args_of(&selected), vec![format!("/select,\"{file}\"")]);
        }
        #[cfg(target_os = "macos")]
        {
            assert_eq!(folder.get_program(), "/usr/bin/open");
            assert_eq!(
                args_of(&folder),
                vec!["-a".to_owned(), "Finder".to_owned(), dir.to_owned()]
            );
            assert_eq!(args_of(&selected), vec!["-R".to_owned(), file.to_owned()]);
        }
        #[cfg(all(not(windows), not(target_os = "macos")))]
        {
            assert_eq!(folder.get_program(), "xdg-open");
            assert_eq!(selected.get_program(), "xdg-open");
            assert_eq!(args_of(&selected), vec![dir.to_owned()], "a file opens its parent folder");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_explorer_folder_args_quote_commas_and_spaces() {
        let dir = r"C:\work space\repo\src\a,b";
        assert_eq!(
            windows_explorer_open_dir_raw_arg(Path::new(r"\\?\C:/work space/repo/src/a,b"))
                .unwrap(),
            format!("\"{dir}\"")
        );
        let folder =
            workspace_reveal_command(Path::new(dir), ContainedEntryKind::Directory).unwrap();
        assert_eq!(args_of(&folder), vec![format!("\"{dir}\"")]);
        assert!(windows_explorer_open_dir_raw_arg(Path::new(r#"C:\bad"quote"#)).is_err());
        assert!(windows_explorer_open_dir_raw_arg(Path::new("C:\\bad\ttab")).is_err());
    }

    #[test]
    fn default_app_allowlist_keeps_executables_and_runnable_scripts_out() {
        for allowed in [
            "notes.md", "report.HTML", "app.tsx", "main.go", "Lib.KT", "styles.scss", "page.vue",
            "query.graphql", "schema.proto", "service.dockerfile", "Dockerfile", ".env.example",
            "data.csv", "deck.pptx", "book.epub", "bundle.tar", "archive.7z", "song.flac",
            "clip.mkv", "photo.heic", "server.log", "setup.cfg", "stats.r",
        ] {
            assert!(is_default_app_open_allowed(Path::new(allowed)).unwrap(), "{allowed} should open");
        }
        // Windows runs these (WSH, the Python or Ruby launcher, cmd, PowerShell, mshta) on "open".
        for blocked in [
            "run.exe", "setup.msi", "build.bat", "build.cmd", "tool.com", "script.ps1", "macro.vbs",
            "job.wsf", "install.sh", "env.bash", "rc.zsh", "Thing.app", "image.dmg", "pkg.pkg",
            "lib.dll", "lib.so", "lib.dylib", "saver.scr", "link.lnk", "keys.reg", "app.jar",
            "page.hta", "script.js", "module.mjs", "module.cjs", "tool.py", "tool.pyw", "tool.rb",
            "index.php", "init.lua", "tool.pl", "script.jse", "script.vbe", "panel.cpl", "README",
        ] {
            assert!(!is_default_app_open_allowed(Path::new(blocked)).unwrap(), "{blocked} must not open");
        }
    }

    #[test]
    fn macos_reveal_never_launches_package_bundles() {
        let to_strings = |args: Vec<std::ffi::OsString>| -> Vec<String> {
            args.into_iter()
                .map(|arg| arg.to_string_lossy().into_owned())
                .collect()
        };

        for bundle in [
            "/workspace/Evil.app",
            "/workspace/Upper.APP",
            "/workspace/Installer.pkg",
            "/workspace/Legacy.mpkg",
            "/workspace/Plug.bundle",
            "/workspace/Core.framework",
            "/workspace/Settings.prefPane",
            "/workspace/Audio.plugin",
            "/workspace/Driver.kext",
            "/workspace/Helper.xpc",
            "/workspace/Preview.qlgenerator",
            "/workspace/Screen.saver",
            "/workspace/Dash.wdgt",
            "/workspace/Auto.workflow",
            "/workspace/Step.action",
            "/workspace/Script.scptd",
        ] {
            assert!(
                is_macos_package_bundle(Path::new(bundle)),
                "{bundle} must be classified as a macOS package bundle"
            );
            assert_eq!(
                to_strings(macos_reveal_open_args(
                    Path::new(bundle),
                    ContainedEntryKind::Directory
                )),
                vec!["-R".to_owned(), bundle.to_owned()],
                "{bundle} directory must be revealed with `-R`, never opened directly"
            );
        }

        let ordinary = "/workspace/src/components";
        assert!(!is_macos_package_bundle(Path::new(ordinary)));
        assert_eq!(
            to_strings(macos_reveal_open_args(
                Path::new(ordinary),
                ContainedEntryKind::Directory
            )),
            vec!["-a".to_owned(), "Finder".to_owned(), ordinary.to_owned()],
            "ordinary directories open via `-a Finder`"
        );

        let regular_file = "/workspace/src/main.rs";
        assert_eq!(
            to_strings(macos_reveal_open_args(
                Path::new(regular_file),
                ContainedEntryKind::File
            )),
            vec!["-R".to_owned(), regular_file.to_owned()],
            "regular files are revealed with `-R`"
        );
    }
}
