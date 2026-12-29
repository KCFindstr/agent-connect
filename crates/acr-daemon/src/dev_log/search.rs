//! The search text of the developer log: `name=value` keeps the entries with that value,
//! `-name=value` drops them, and the rest is looked up as one phrase. A value with spaces is quoted.
//! `apps/web/src/features/dev-log/devLogSearch.ts` writes the same form.

use std::borrow::Cow;

use acr_core::dev_log::{DevLogEntry, DevLogFieldValue, DevLogSource};

struct Term {
    name: String,
    value: String,
    hide: bool,
}

pub(super) struct Search {
    terms: Vec<Term>,
    phrase: String,
}

impl Search {
    pub(super) fn parse(text: &str) -> Self {
        let mut terms = Vec::new();
        let mut words = Vec::new();
        let mut rest = text.trim_start();
        while !rest.is_empty() {
            let read = if let Some((term, length)) = read_term(rest) {
                terms.push(term);
                length
            } else {
                let length = rest.find(char::is_whitespace).unwrap_or(rest.len());
                words.push(&rest[..length]);
                length
            };
            rest = rest[read..].trim_start();
        }
        Self {
            terms,
            phrase: words.join(" ").to_ascii_lowercase(),
        }
    }

    pub(super) fn matches(&self, entry: &DevLogEntry) -> bool {
        self.terms.iter().all(|term| term.is_in(entry) != term.hide)
            && (self.phrase.is_empty() || has_phrase(entry, &self.phrase))
    }
}

impl Term {
    /// The entry's own columns count like fields.
    fn is_in(&self, entry: &DevLogEntry) -> bool {
        let source = match entry.source {
            DevLogSource::Daemon => "daemon",
            DevLogSource::Request => "request",
            DevLogSource::Client => "client",
        };
        let own = [
            ("target", entry.target.as_str()),
            ("message", entry.message.as_str()),
            ("level", entry.level.as_str()),
            ("source", source),
        ];
        let same = |name: &str, value: &str| {
            name.eq_ignore_ascii_case(&self.name) && value.eq_ignore_ascii_case(&self.value)
        };
        own.iter().any(|(name, value)| same(name, value))
            || entry
                .fields
                .iter()
                .any(|(name, value)| same(name, &field_text(value)))
    }
}

/// The term at the start of `text` and its length in bytes.
fn read_term(text: &str) -> Option<(Term, usize)> {
    let hide = text.starts_with('-');
    let equals = text.find('=')?;
    let name = text.get(usize::from(hide)..equals)?;
    let mut letters = name.chars();
    if !letters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        || !letters.all(|one| one.is_ascii_alphanumeric() || matches!(one, '_' | '.' | '-'))
    {
        return None;
    }
    let after = &text[equals + 1..];
    let (value, length) = match after.strip_prefix('"') {
        Some(quoted) => read_quoted(quoted).map(|(value, length)| (value, length + 1))?,
        None => {
            let length = after.find(char::is_whitespace).unwrap_or(after.len());
            (after[..length].to_owned(), length)
        }
    };
    let ends = after[length..]
        .chars()
        .next()
        .is_none_or(char::is_whitespace);
    (length > 0 && ends).then(|| {
        let name = name.to_owned();
        (Term { name, value, hide }, equals + 1 + length)
    })
}

/// Reads to the closing quote; a backslash keeps the next character as it is.
fn read_quoted(text: &str) -> Option<(String, usize)> {
    let mut value = String::new();
    let mut chars = text.char_indices();
    loop {
        match chars.next()? {
            (at, '"') => return Some((value, at + 1)),
            (_, '\\') => value.push(chars.next()?.1),
            (_, other) => value.push(other),
        }
    }
}

fn field_text(value: &DevLogFieldValue) -> Cow<'_, str> {
    match value {
        DevLogFieldValue::String(text) => Cow::Borrowed(text),
        DevLogFieldValue::Int(number) => Cow::Owned(number.to_string()),
        DevLogFieldValue::Float(number) => Cow::Owned(number.to_string()),
        DevLogFieldValue::Bool(true) => Cow::Borrowed("true"),
        DevLogFieldValue::Bool(false) => Cow::Borrowed("false"),
        DevLogFieldValue::Null => Cow::Borrowed("null"),
    }
}

fn has_phrase(entry: &DevLogEntry, phrase: &str) -> bool {
    let has = |text: &str| text.to_ascii_lowercase().contains(phrase);
    has(&entry.target)
        || has(&entry.message)
        || entry
            .fields
            .iter()
            .any(|(name, value)| has(name) || has(&field_text(value)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use acr_core::dev_log::DevLogLevel;
    use std::collections::BTreeMap;

    #[test]
    fn terms_compare_whole_values_and_the_rest_is_one_phrase() {
        let entry = DevLogEntry {
            seq: 1,
            at: chrono::Utc::now(),
            level: DevLogLevel::Warn,
            source: DevLogSource::Daemon,
            target: "acr_daemon::chat".into(),
            message: "Turn \"one\" failed".into(),
            fields: BTreeMap::from([
                ("seat_id".into(), DevLogFieldValue::text("s-1")),
                ("path".into(), DevLogFieldValue::text(r"C:\my files")),
                ("status".into(), DevLogFieldValue::Int(500)),
                ("empty".into(), DevLogFieldValue::text("")),
            ]),
        };
        let matches = |text: &str| Search::parse(text).matches(&entry);
        for kept in [
            "",
            "seat_id=s-1",
            "SEAT_ID=S-1 status=500",
            r#"path="C:\\my files" failed"#,
            r#"message="Turn \"one\" failed""#,
            r#"empty="""#,
            "target=acr_daemon::chat level=warn source=daemon",
            "-seat_id=s-2 -missing=1",
            "my files",
        ] {
            assert!(matches(kept), "{kept}");
        }
        for dropped in [
            "seat_id=s",
            "-seat_id=s-1",
            "missing=1",
            "seat_id=s-1 other words",
            "status=500 -target=acr_daemon::chat",
            // Not a term: the quote is still open, or there is no value.
            r#"message="Turn"#,
            "seat_id=",
            "=s-1",
        ] {
            assert!(!matches(dropped), "{dropped}");
        }
    }
}
