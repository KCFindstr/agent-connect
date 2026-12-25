use std::collections::BTreeMap;
use std::future::Future;
use std::path::PathBuf;

use acr_core::artifact_fs::{is_symlink_or_reparse, reject_symlink_or_reparse_ancestors_existing};
use acr_core::error::{CoreError, RejectionCode};
use acr_core::harness_health::{HarnessAuth, HarnessHealth, HarnessInstallState};
use acr_core::sqlite::{
    diagnostics::{DatabaseDiagnostics, WalCheckpointReport},
    SqliteStore,
};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub data_dir: PathBuf,
    pub data_dir_exists: bool,
    pub data_dir_readable: bool,
    pub data_dir_writable: bool,
    pub database_path: PathBuf,
    pub database_exists: bool,
    pub database_readable: bool,
    pub database: Option<DatabaseDiagnostics>,
    pub database_error: Option<String>,
    pub checkpoint: Option<WalCheckpointReport>,
    pub checkpoint_error: Option<String>,
    pub tools: BTreeMap<&'static str, Option<PathBuf>>,
    pub harnesses: Vec<HarnessHealth>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub id: String,
    pub status: DoctorStatus,
    pub detail: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DoctorStatus {
    Ok,
    Warning,
    Failed,
    Unavailable,
}

impl DoctorReport {
    pub fn checks(&self) -> Vec<DoctorCheck> {
        let mut checks = vec![
            DoctorCheck {
                id: "data_directory".into(),
                status: if self.data_dir_exists && self.data_dir_readable && self.data_dir_writable
                {
                    DoctorStatus::Ok
                } else {
                    DoctorStatus::Failed
                },
                detail: Some(format!(
                    "exists {}, readable {}, writable {}",
                    self.data_dir_exists, self.data_dir_readable, self.data_dir_writable
                )),
            },
            DoctorCheck {
                id: "database".into(),
                status: if !self.database_exists {
                    DoctorStatus::Unavailable
                } else if self.database_readable
                    && self.database.is_some()
                    && self.database_error.is_none()
                {
                    DoctorStatus::Ok
                } else {
                    DoctorStatus::Failed
                },
                detail: self
                    .database_error
                    .as_deref()
                    .map(acr_core::redaction::redact_sensitive_text),
            },
        ];
        checks.extend(self.tools.iter().map(|(name, path)| DoctorCheck {
            id: format!("tool:{name}"),
            status: if path.is_some() {
                DoctorStatus::Ok
            } else {
                DoctorStatus::Unavailable
            },
            detail: path.as_ref().map(|path| path.display().to_string()),
        }));
        checks.extend(self.harnesses.iter().map(|harness| {
            DoctorCheck {
                id: format!(
                    "harness:{}",
                    crate::harness_health::local_auth_key(harness.harness)
                ),
                status: match harness.state {
                    HarnessInstallState::Ready if harness.auth == HarnessAuth::SignedIn => {
                        DoctorStatus::Ok
                    }
                    HarnessInstallState::Ready
                    | HarnessInstallState::UntestedVersion
                    | HarnessInstallState::Outdated => DoctorStatus::Warning,
                    HarnessInstallState::Missing => DoctorStatus::Unavailable,
                    _ => DoctorStatus::Failed,
                },
                detail: match (
                    &harness.state,
                    &harness.version,
                    &harness.tested_version,
                    &harness.minimum_version,
                ) {
                    (HarnessInstallState::Outdated, Some(ver), _, Some(min)) => {
                        Some(format!("{ver} (older than tested {min})"))
                    }
                    (HarnessInstallState::Outdated, Some(ver), _, None) => {
                        Some(format!("{ver} (older version)"))
                    }
                    (HarnessInstallState::UntestedVersion, Some(ver), Some(tested), _) => {
                        Some(format!("{ver} (newer than tested {tested})"))
                    }
                    (HarnessInstallState::UntestedVersion, Some(ver), None, _) => {
                        Some(format!("{ver} (newer version)"))
                    }
                    (HarnessInstallState::UntestedVersion, None, Some(tested), _) => {
                        Some(format!("unrecognized version (tested {tested})"))
                    }
                    (HarnessInstallState::SignedOut, Some(ver), _, _) => {
                        Some(format!("{ver} (signed out)"))
                    }
                    (HarnessInstallState::SignedOut, None, _, _) => Some("signed out".into()),
                    // A ready CLI can carry a hint too (grok without approvals): show both.
                    _ => match (&harness.version, &harness.reason_code) {
                        (Some(ver), Some(reason)) => Some(format!("{ver} ({reason})")),
                        (ver, reason) => reason.clone().or_else(|| ver.clone()),
                    },
                },
            }
        }));
        checks
    }
}

pub async fn inspect(
    data_dir: PathBuf,
    database_path: PathBuf,
    checkpoint: bool,
    harnesses: impl Future<Output = Vec<HarnessHealth>>,
) -> DoctorReport {
    let runtime = tokio::runtime::Handle::current();
    let local = tokio::task::spawn_blocking({
        let data_dir = data_dir.clone();
        let database_path = database_path.clone();
        move || runtime.block_on(inspect_local(data_dir, database_path, checkpoint))
    });
    let (local, harnesses) = tokio::join!(local, harnesses);
    let mut report = local.unwrap_or_else(|err| DoctorReport {
        data_dir,
        data_dir_exists: false,
        data_dir_readable: false,
        data_dir_writable: false,
        database_path,
        database_exists: false,
        database_readable: false,
        database: None,
        database_error: Some(format!("local diagnostics task failed: {err}")),
        checkpoint: None,
        checkpoint_error: checkpoint.then(|| format!("local diagnostics task failed: {err}")),
        tools: BTreeMap::new(),
        harnesses: Vec::new(),
    });
    report.harnesses = harnesses;
    report
}

async fn inspect_local(
    data_dir: PathBuf,
    database_path: PathBuf,
    checkpoint: bool,
) -> DoctorReport {
    let mut checkpoint_report = None;
    let mut checkpoint_error = None;
    let (database_exists, database_readable, database, database_error) =
        match std::fs::symlink_metadata(&database_path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                checkpoint_error = checkpoint.then(|| {
                    format!(
                        "--checkpoint requires an existing SQLite database. Database `{}` does not exist",
                        database_path.display()
                    )
                });
                (false, false, None, None)
            }
            Err(err) => {
                let error = format!(
                    "failed inspecting database `{}`: {err}",
                    database_path.display()
                );
                checkpoint_error = checkpoint.then(|| error.clone());
                (true, false, None, Some(error))
            }
            Ok(meta) => {
                let path_check = if is_symlink_or_reparse(&meta) {
                    Err(CoreError::rejected(
                        RejectionCode::Forbidden,
                        format!(
                            "blocked symlink/reparse point at `{}`",
                            database_path.display()
                        ),
                    ))
                } else if !meta.is_file() {
                    Err(CoreError::rejected(
                        RejectionCode::InvalidInput,
                        format!(
                            "database `{}` is not a regular file",
                            database_path.display()
                        ),
                    ))
                } else {
                    reject_symlink_or_reparse_ancestors_existing(&database_path)
                };
                match path_check {
                    Err(err) => {
                        let error = err.to_string();
                        checkpoint_error = checkpoint.then(|| error.clone());
                        (true, false, None, Some(error))
                    }
                    Ok(()) => {
                        if checkpoint {
                            match SqliteStore::checkpoint_wal_truncate(&database_path).await {
                                Ok(result) => {
                                    let busy = (result.report.busy != 0).then_some(
                                        "WAL checkpoint incomplete because SQLite is busy",
                                    );
                                    checkpoint_error = match (busy, result.post_error) {
                                        (Some(busy), Some(err)) => Some(format!("{busy}. {err}")),
                                        (None, Some(err)) => Some(err.to_string()),
                                        (Some(busy), None) => Some(busy.to_owned()),
                                        (None, None) => None,
                                    };
                                    checkpoint_report = Some(result.report);
                                }
                                Err(err) => checkpoint_error = Some(err.to_string()),
                            }
                        }
                        match std::fs::File::open(&database_path) {
                            Ok(_) => match SqliteStore::inspect_database(&database_path).await {
                                Ok(diagnostics) => {
                                    let error = (diagnostics.quick_check.as_slice() != ["ok"])
                                        .then(|| {
                                            format!(
                                                "SQLite quick_check failed: {}",
                                                diagnostics.quick_check.join(", ")
                                            )
                                        });
                                    (true, true, Some(diagnostics), error)
                                }
                                Err(err) => (true, true, None, Some(err.to_string())),
                            },
                            Err(err) => (
                                true,
                                false,
                                None,
                                Some(format!(
                                    "failed opening database `{}`: {err}",
                                    database_path.display()
                                )),
                            ),
                        }
                    }
                }
            }
        };
    DoctorReport {
        data_dir_exists: data_dir.is_dir(),
        data_dir_readable: std::fs::read_dir(&data_dir).is_ok(),
        data_dir_writable: std::fs::metadata(&data_dir)
            .is_ok_and(|meta| meta.is_dir() && !meta.permissions().readonly()),
        data_dir,
        database_path,
        database_exists,
        database_readable,
        database,
        database_error,
        checkpoint: checkpoint_report,
        checkpoint_error,
        harnesses: Vec::new(),
        tools: ["git"]
            .into_iter()
            .map(|name| (name, find_on_path(name)))
            .collect(),
    }
}

fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    #[cfg(windows)]
    let extensions = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT".into());
    std::env::split_paths(&path).find_map(|dir| {
        #[cfg(windows)]
        return extensions
            .split(';')
            .filter(|ext| ext.starts_with('.'))
            .map(|ext| dir.join(format!("{name}{ext}")))
            .find(|path| path.is_file());
        #[cfg(not(windows))]
        {
            use std::os::unix::fs::PermissionsExt;
            let candidate = dir.join(name);
            let metadata = candidate.metadata().ok()?;
            (metadata.is_file() && metadata.permissions().mode() & 0o111 != 0).then_some(candidate)
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn local_inspection_runs_on_the_blocking_pool() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .max_blocking_threads(1)
            .build()
            .unwrap();
        runtime.block_on(async {
            let (release, wait) = std::sync::mpsc::channel();
            let occupied = tokio::task::spawn_blocking(move || {
                wait.recv_timeout(Duration::from_secs(5)).unwrap()
            });
            let scratch = crate::repository_inspection::Scratch::new().unwrap();
            let mut report = Box::pin(inspect(
                scratch.path().to_path_buf(),
                scratch.path().join("missing.sqlite"),
                false,
                async { Vec::new() },
            ));
            let pending = tokio::time::timeout(Duration::from_millis(50), &mut report).await;
            release.send(()).unwrap();
            occupied.await.unwrap();
            assert!(
                pending.is_err(),
                "inspection must wait for a blocking thread"
            );
            let report = report.await;
            assert!(report.data_dir_exists);
            assert!(!report.database_exists);
        });
    }
}
