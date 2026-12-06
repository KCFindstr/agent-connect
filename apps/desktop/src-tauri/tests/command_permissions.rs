use std::collections::BTreeSet;

#[test]
fn app_handler_manifest_and_main_permissions_match() {
    let handler = include_str!("../src/lib.rs")
        .split_once("tauri::generate_handler![")
        .unwrap()
        .1
        .split_once(']')
        .unwrap()
        .0;
    let invoked = handler
        .split(',')
        .filter(|entry| !entry.trim().is_empty())
        .map(|entry| entry.trim().rsplit_once("::").unwrap().1.to_owned())
        .collect::<BTreeSet<_>>();
    let manifest = include_str!("../build.rs")
        .split_once(".commands(&[")
        .unwrap()
        .1
        .split_once(']')
        .unwrap()
        .0
        .split(',')
        .filter(|entry| !entry.trim().is_empty())
        .map(|entry| entry.trim().trim_matches('"').to_owned())
        .collect::<BTreeSet<_>>();
    let capability: serde_json::Value =
        serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
    let allowed = capability["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|entry| entry.as_str().unwrap().strip_prefix("allow-"))
        .map(|name| name.replace('-', "_"))
        .collect::<BTreeSet<_>>();
    assert!(!invoked.is_empty());
    assert_eq!(invoked, manifest);
    assert_eq!(invoked, allowed);
    assert!(allowed.contains("get_window_fullscreen"));
    assert!(allowed.contains("set_window_fullscreen"));
    assert_eq!(capability["windows"], serde_json::json!(["main"]));
}
