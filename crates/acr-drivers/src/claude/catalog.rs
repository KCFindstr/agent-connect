//! Models Claude Code knows about but does not list yet.
//!
//! The CLI caches the account's model catalog in `<config dir>/cache/model-catalog`. A model that
//! came out after the installed CLI is in that file and works with `--model`, but is missing from
//! the `initialize` answer until the CLI is updated. This adds such models to that answer, in the
//! CLI's own shape. The cache is private to the CLI, so anything unexpected in it changes nothing.

use std::path::Path;

use serde_json::{json, Value};

use crate::discovery::SemVer;

const MAX_CATALOG_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CATALOG_FILES: usize = 256;

/// Adds the signed-in account's cached models to `init.models`.
pub(super) async fn add_cached_models(init: &mut Value) {
    let Some(organization) = init
        .get("stored_login_organization_uuid")
        .and_then(Value::as_str)
        .and_then(|id| uuid::Uuid::parse_str(id).ok())
    else {
        return;
    };
    let Some(dir) = super::resolve_claude_config_dir() else {
        return;
    };
    let dir = dir.join("cache").join("model-catalog");
    let catalog =
        tokio::task::spawn_blocking(move || read_newest(&dir, &organization.to_string())).await;
    if let Ok(Some(catalog)) = catalog {
        merge(init, &catalog);
    }
}

/// The CLI names its files `<organization>-<hash>-cc.json`; other surfaces use other endings.
fn read_newest(dir: &Path, organization: &str) -> Option<Value> {
    let prefix = format!("{organization}-");
    let (_, path) = std::fs::read_dir(dir)
        .ok()?
        .take(MAX_CATALOG_FILES)
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|name| name.starts_with(&prefix) && name.ends_with("-cc.json"))
        })
        .filter_map(|entry| {
            let meta = entry.metadata().ok()?;
            (meta.is_file() && meta.len() <= MAX_CATALOG_BYTES)
                .then(|| Some((meta.modified().ok()?, entry.path())))?
        })
        .max_by_key(|(modified, _)| *modified)?;
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}

fn merge(init: &mut Value, catalog: &Value) {
    let version = init
        .get("claude_code_version")
        .and_then(Value::as_str)
        .and_then(SemVer::parse_from_banner);
    let Some(cached) = catalog
        .pointer("/catalog/config/models")
        .and_then(Value::as_array)
    else {
        return;
    };
    let Some(listed) = init.get_mut("models").and_then(Value::as_array_mut) else {
        return;
    };
    // An older CLI says nothing about auto mode, and must keep being read as too old for it.
    let reports_auto_mode = listed
        .iter()
        .any(|model| model.get("supportsAutoMode").is_some());
    // Backwards, so each new model lands right before the listed one that follows it.
    let mut before = None;
    for model in cached.iter().take(200).rev() {
        let Some(id) = model.get("id").and_then(Value::as_str) else {
            continue;
        };
        if let Some(index) = listed.iter().position(|entry| {
            entry.get("value").and_then(Value::as_str) != Some("default")
                && [entry.get("value"), entry.get("resolvedModel")]
                    .iter()
                    .any(|value| value.and_then(Value::as_str) == Some(id))
        }) {
            before = Some(index);
            continue;
        }
        if !offered(model, version.as_ref()) {
            continue;
        }
        let runtime = model.get("runtime");
        let mut entry = json!({
            "value": id,
            "resolvedModel": id,
            "displayName": model.get("name"),
            "description": model.get("description"),
            "supportedEffortLevels": runtime.and_then(|runtime| runtime.get("effort_levels")),
        });
        if reports_auto_mode {
            let refused =
                model.get("auto_permission_mode").and_then(Value::as_str) == Some("unavailable");
            entry["supportsAutoMode"] = json!(!refused);
        }
        let index = before.unwrap_or(listed.len());
        listed.insert(index, entry);
        before = Some(index);
    }
}

/// A current model the installed CLI is new enough to run.
fn offered(model: &Value, version: Option<&SemVer>) -> bool {
    let current = matches!(
        model.get("section").and_then(Value::as_str),
        Some("main" | "overflow")
    ) && model.get("disabled").and_then(Value::as_bool) != Some(true);
    let supported = match model.get("min_claude_code_version") {
        None | Some(Value::Null) => true,
        Some(minimum) => minimum
            .as_str()
            .and_then(SemVer::parse_from_banner)
            .is_some_and(|minimum| version.is_some_and(|version| *version >= minimum)),
    };
    current && supported
}

#[cfg(test)]
mod tests {
    use super::*;

    const ORGANIZATION: &str = "11111111-2222-4333-8444-555555555555";

    fn init() -> Value {
        json!({
            "claude_code_version": "2.1.346",
            "commands": [],
            "models": [
                { "value": "default", "resolvedModel": "claude-opus-5-5", "displayName": "Default (recommended)", "supportsAutoMode": true },
                { "value": "opus", "resolvedModel": "claude-opus-5-5", "displayName": "Opus 5.5", "supportsAutoMode": true },
                { "value": "sonnet", "resolvedModel": "claude-sonnet-5-5", "displayName": "Sonnet 5.5", "supportsAutoMode": true },
                { "value": "claude-opus-5", "resolvedModel": "claude-opus-5", "displayName": "Opus 5", "supportsAutoMode": true }
            ]
        })
    }

    fn catalog() -> Value {
        let model = |id: &str, name: &str, section: &str| json!({ "id": id, "name": name, "section": section, "runtime": { "effort_levels": ["low", "max"] } });
        let mut newer_cli = model("claude-next", "Next", "main");
        newer_cli["min_claude_code_version"] = json!("2.2.0");
        let mut disabled = model("claude-off", "Off", "main");
        disabled["disabled"] = json!(true);
        let mut no_auto = model("claude-small", "Small", "overflow");
        no_auto["auto_permission_mode"] = json!("unavailable");
        json!({ "catalog": { "config": { "models": [
            model("claude-opus-5-6", "Opus 5.6", "main"),
            model("claude-opus-5-5", "Opus 5.5", "main"),
            model("claude-sonnet-5-6", "Sonnet 5.6", "main"),
            model("claude-sonnet-5-5", "Sonnet 5.5", "main"),
            newer_cli,
            disabled,
            model("claude-opus-5", "Opus 5", "overflow"),
            no_auto,
            model("claude-old", "Old", "deprecated"),
        ] } } })
    }

    fn values(init: &Value) -> Vec<&str> {
        init["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|model| model["value"].as_str().unwrap())
            .collect()
    }

    #[test]
    fn models_newer_than_the_cli_are_listed_beside_their_family() {
        let mut init = init();
        merge(&mut init, &catalog());
        assert_eq!(
            values(&init),
            [
                "default",
                "claude-opus-5-6",
                "opus",
                "claude-sonnet-5-6",
                "sonnet",
                "claude-opus-5",
                "claude-small",
            ]
        );
        let details = super::super::claude_probe_details(&init, &Value::Null, None);
        let added = details
            .models
            .iter()
            .find(|model| model.id == "claude-opus-5-6")
            .unwrap();
        assert_eq!(added.label, "Opus 5.6");
        assert_eq!(added.efforts, ["low", "max"]);
        assert!(!added.is_default);
        assert!(added.smart_approval.unwrap().available);
        assert!(!super::super::claude_smart_approval(&init, "claude-small").available);

        let again = init.clone();
        merge(&mut init, &catalog());
        assert_eq!(init, again, "a CLI that lists them already gains nothing");
    }

    #[test]
    fn an_unreadable_catalog_changes_nothing() {
        for catalog in [
            Value::Null,
            json!({ "catalog": { "config": { "models": {} } } }),
            json!({ "catalog": { "config": { "models": [1, {}, { "id": 5 }] } } }),
        ] {
            let mut init = init();
            merge(&mut init, &catalog);
            assert_eq!(init, self::init());
        }
    }

    #[test]
    fn only_the_signed_in_organizations_newest_catalog_is_read() {
        let dir = std::env::temp_dir().join(format!("acr-catalog-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(read_newest(&dir, ORGANIZATION).is_none());
        let now = std::time::SystemTime::now();
        for (name, age, body) in [
            (format!("{ORGANIZATION}-a-cc.json"), 60, "1"),
            (format!("{ORGANIZATION}-b-cc.json"), 30, "2"),
            (format!("{ORGANIZATION}-b-ccd.json"), 0, "3"),
            (format!("{ORGANIZATION}-b-cc.badges.json"), 0, "4"),
            (
                "99999999-2222-4333-8444-555555555555-c-cc.json".into(),
                0,
                "5",
            ),
        ] {
            let path = dir.join(name);
            std::fs::write(&path, body).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(now - std::time::Duration::from_secs(age))
                .unwrap();
        }
        let newest = read_newest(&dir, ORGANIZATION);
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(newest, Some(json!(2)));
    }
}
