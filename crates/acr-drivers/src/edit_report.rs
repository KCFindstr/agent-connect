use acr_core::review::FILE_DIFF_LIMIT;

pub(crate) fn bounded(text: &str, limit: usize) -> String {
    text[..text.floor_char_boundary(limit.min(text.len()))].to_owned()
}

pub(crate) fn content(text: &str) -> String {
    bounded(text, FILE_DIFF_LIMIT + 4)
}
