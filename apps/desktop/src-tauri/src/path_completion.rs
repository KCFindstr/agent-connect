pub(crate) fn complete(prefix: &str) -> Vec<String> {
    acr_daemon::path_completion::complete(prefix)
}
