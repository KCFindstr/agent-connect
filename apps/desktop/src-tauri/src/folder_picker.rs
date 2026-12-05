use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use acr_core::error::{CoreError, CoreRejection, CoreResult, RejectionCode};
use tauri::{Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

static OPEN: AtomicBool = AtomicBool::new(false);

/// Only one dialog at a time, freed on every way out.
struct OneDialog;

impl OneDialog {
    fn open() -> CoreResult<Self> {
        if OPEN.swap(true, Ordering::SeqCst) {
            return Err(CoreError::rejected(
                RejectionCode::Conflict,
                "a folder dialog is already open",
            ));
        }
        Ok(Self)
    }
}

impl Drop for OneDialog {
    fn drop(&mut self) {
        OPEN.store(false, Ordering::SeqCst);
    }
}

fn refused(message: &str) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, message)
}

/// The canonical path of a directory on this computer.
fn local_directory(path: &Path) -> CoreResult<String> {
    let canonical = path
        .canonicalize()
        .map_err(|_| refused("this folder cannot be opened"))?;
    if !canonical.is_dir() {
        return Err(refused("this is not a folder"));
    }
    let plain: PathBuf = acr_core::artifact_fs::normalize_windows_verbatim_prefix(&canonical)?;
    let text = plain
        .to_str()
        .ok_or_else(|| refused("the name of this folder is not valid text"))?;
    if text.starts_with(r"\\") || text.starts_with("//") {
        return Err(refused("this folder is not on this computer"));
    }
    Ok(text.to_owned())
}

/// Lets the user choose a folder. It returns the path only: nothing is registered or trusted.
#[tauri::command]
pub async fn pick_directory(window: WebviewWindow) -> Result<Option<String>, CoreRejection> {
    let pick = async {
        if window.label() != "main" {
            return Err(CoreError::rejected(
                RejectionCode::Forbidden,
                "only the main window may open a folder dialog",
            ));
        }
        let _one = OneDialog::open()?;
        let (done, chosen) = tokio::sync::oneshot::channel();
        window
            .app_handle()
            .dialog()
            .file()
            .set_parent(&window)
            .pick_folder(move |path| {
                let _ = done.send(path);
            });
        let Some(path) = chosen.await.ok().flatten() else {
            return Ok(None);
        };
        let path = path
            .into_path()
            .map_err(|_| refused("this folder is not on this computer"))?;
        tokio::task::spawn_blocking(move || local_directory(&path))
            .await
            .map_err(|_| CoreError::Storage("folder check failed".into()))?
            .map(Some)
    };
    pick.await.map_err(|err: CoreError| err.to_wire_rejection())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_dialog_is_refused_until_the_first_one_ends() {
        let first = OneDialog::open().unwrap();
        let Err(CoreError::Rejected { code, .. }) = OneDialog::open() else {
            panic!("a second dialog opened");
        };
        assert_eq!(code, RejectionCode::Conflict);
        drop(first);
        drop(OneDialog::open().unwrap());
    }

    #[test]
    fn only_a_folder_on_this_computer_is_returned() {
        let root = std::env::temp_dir().join(format!("acr-pick-{}", uuid::Uuid::new_v4()));
        let folder = root.join("a folder");
        std::fs::create_dir_all(&folder).unwrap();
        let file = root.join("file.txt");
        std::fs::write(&file, "x").unwrap();
        let path = local_directory(&folder.join("..").join("a folder")).unwrap();
        assert!(!path.contains("..") && !path.starts_with(r"\\"));
        assert!(Path::new(&path).is_dir());
        for bad in [file, root.join("missing")] {
            assert!(local_directory(&bad).is_err());
        }
        std::fs::remove_dir_all(&root).unwrap();
    }
}
