use std::collections::BTreeMap;

use acr_core::briefing::DriverLaunchDetails;
use acr_core::redaction::{redact_sensitive_text, strip_bidi_overrides};

use crate::protocol::DriverLaunchRequest;

const REDACTED: &str = "[REDACTED]";

pub(crate) fn build_details(
    executable: Option<&str>,
    args: &[String],
    environment_names: Option<Vec<String>>,
    request: &DriverLaunchRequest,
    approval_settings: BTreeMap<String, String>,
    sandbox: Option<&str>,
) -> DriverLaunchDetails {
    let mut hide_next = false;
    let mut arguments = Vec::with_capacity(args.len());
    for arg in args {
        if hide_next {
            arguments.push(REDACTED.into());
            hide_next = false;
            continue;
        }
        hide_next = matches!(
            arg.as_str(),
            "--settings"
                | "--mcp-config"
                | "--plugin-dir"
                | "--append-system-prompt-file"
                | "--resume"
                | "--api-key"
                | "--token"
                | "--password"
        );
        if arg.starts_with("projects.") || arg.starts_with("projects={") {
            arguments.push("projects.[REDACTED].trust_level".into());
        } else {
            arguments.push(redact_sensitive_text(&strip_bidi_overrides(arg)));
        }
    }
    DriverLaunchDetails {
        executable_display_path: executable
            .map(|path| redact_sensitive_text(&strip_bidi_overrides(path))),
        arguments,
        environment_names: environment_names.unwrap_or_else(|| {
            crate::process::build_sanitized_env(request.port_base, &request.env_allowlist)
                .into_keys()
                .collect()
        }),
        approval_settings,
        sandbox: sandbox.map(str::to_owned),
        user_codex_mcp_servers: Vec::new(),
        ..Default::default()
    }
}
