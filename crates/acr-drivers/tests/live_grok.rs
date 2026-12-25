//! Live read-only checks with the installed Grok CLI (`grok agent --no-leader stdio`).
//! Ignored by default so CI without a signed-in Grok account stays offline:
//! `cargo test -p acr-drivers --test live_grok -- --ignored --nocapture`

use std::collections::BTreeSet;
use std::path::PathBuf;

use acr_core::domain::HarnessKind;
use acr_core::harness_health::{HarnessAuth, HarnessInstallState};
use acr_drivers::{AcpVendor, AgentDriver, GenericAcpDriver};

fn grok_sessions_dir() -> Option<PathBuf> {
    let base = std::env::var_os("GROK_HOME")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .or_else(|| acr_drivers::home::os_home_dir().map(|home| home.join(".grok")))?;
    Some(base.join("sessions"))
}

fn list_session_entries() -> BTreeSet<String> {
    let Some(dir) = grok_sessions_dir() else {
        return BTreeSet::new();
    };
    std::fs::read_dir(dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect()
}

#[tokio::test]
#[ignore = "requires a signed-in Grok CLI"]
async fn live_grok_probe_health_and_provider_usage_read_real_quota_without_creating_sessions() {
    let sessions_before = list_session_entries();
    let driver = GenericAcpDriver::new(AcpVendor::Grok);

    let health = driver.probe_health().await;
    println!(
        "grok health: state={:?} version={:?} auth={:?} account={:?} quota={:?}",
        health.state, health.version, health.auth, health.account_label, health.quota
    );
    assert!(
        matches!(
            health.state,
            HarnessInstallState::Ready | HarnessInstallState::UntestedVersion
        ),
        "expected usable Grok health, got {:?}",
        health.state
    );
    assert_eq!(health.auth, HarnessAuth::SignedIn);
    assert!(
        !health.quota.is_empty(),
        "expected Grok probe_health to report at least one billing quota window"
    );
    let q = &health.quota[0];
    let used = q.used_percent.expect("Grok quota must include used_percent");
    assert!(
        (0.0..=100.0).contains(&used),
        "used_percent out of range: {used}"
    );
    assert!(
        q.resets_at.is_some(),
        "expected Grok quota window to report resets_at"
    );

    let usage = driver.read_provider_usage().await;
    println!(
        "grok provider_usage: harness={:?} note={:?} windows={:?}",
        usage.harness, usage.note, usage.windows
    );
    assert_eq!(usage.harness, HarnessKind::Grok);
    assert!(
        !usage.windows.is_empty(),
        "expected read_provider_usage to return Grok quota windows"
    );
    let w = &usage.windows[0];
    assert_eq!(w.bucket, q.label);
    let util = w.utilization.expect("utilization present");
    assert!((0.0..=1.0).contains(&util));
    assert!((util - used / 100.0).abs() < 0.05);
    assert!(w.resets_at.is_some());

    let sessions_after = list_session_entries();
    assert_eq!(
        sessions_before, sessions_after,
        "probing Grok health and reading billing usage must not leave new ~/.grok/sessions entries"
    );
}

#[tokio::test]
#[ignore = "run with GROK_HOME pointing to an empty temporary directory"]
async fn live_grok_signed_out_reports_signed_out_and_empty_quota() {
    let grok_home = std::env::var_os("GROK_HOME")
        .filter(|path| !path.is_empty())
        .expect("set GROK_HOME to an isolated empty temp directory for signed-out live check");
    assert!(
        std::fs::read_dir(&grok_home)
            .map(|mut it| it.next().is_none())
            .unwrap_or(true),
        "GROK_HOME must be empty before signed-out test"
    );
    let driver = GenericAcpDriver::new(AcpVendor::Grok);
    let usage = driver.read_provider_usage().await;
    println!("signed-out grok provider_usage: {usage:?}");
    assert_eq!(usage.harness, HarnessKind::Grok);
    assert!(usage.windows.is_empty());
    assert_eq!(usage.note.as_deref(), Some("HARNESS_SIGNED_OUT"));
}
