//! MCP elicitation forms: questions built from a `requested_schema`, and the typed answers
//! sent back. Shared by the Claude and Codex drivers.

use std::collections::{BTreeMap, HashSet};

use acr_core::redaction::{is_sensitive_key, redact_sensitive_text};
use acr_core::runtime::{
    AnswerFormat, AnswerRules, AnswerValueType, InteractiveQuestion, InteractiveQuestionOption,
};
use serde_json::{json, Value};

use crate::protocol::{DriverError, DriverResult};

/// What kind of value one field of an MCP elicitation form takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ElicitationValueKind {
    Text,
    Number,
    Integer,
    Boolean,
    Choice,
    MultiChoice,
}

/// One field of an MCP elicitation form, kept to validate and type the user's answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ElicitationField {
    pub id: String,
    pub kind: ElicitationValueKind,
    pub required: bool,
    pub options: Vec<String>,
    /// The label shown for each of `options`, in the same order. An answer that names a label is
    /// sent as its option's id, as the approval store accepts either.
    pub option_labels: Vec<String>,
    /// A password or token: its answer goes back exactly as typed, never trimmed.
    pub secret: bool,
    pub rules: Option<AnswerRules>,
}

pub const MAX_ELICITATION_FIELDS: usize = 32;

/// Longest default value prefilled on the card.
const MAX_DEFAULT_CHARS: usize = 4096;

/// The limits a field's schema sets on its answer, if any.
fn elicitation_rules(kind: ElicitationValueKind, prop: &Value) -> Option<AnswerRules> {
    let count = |key: &str| prop.get(key).and_then(Value::as_u64);
    let number = |key: &str| match prop.get(key) {
        Some(Value::Number(number)) => Some(number.clone()),
        _ => None,
    };
    let rules = match kind {
        ElicitationValueKind::Text => AnswerRules {
            min_length: count("minLength"),
            max_length: count("maxLength"),
            format: match prop.get("format").and_then(Value::as_str) {
                Some("email") => Some(AnswerFormat::Email),
                Some("uri") => Some(AnswerFormat::Uri),
                Some("date") => Some(AnswerFormat::Date),
                Some("date-time") => Some(AnswerFormat::DateTime),
                _ => None,
            },
            ..AnswerRules::default()
        },
        ElicitationValueKind::Number | ElicitationValueKind::Integer => AnswerRules {
            value_type: Some(if kind == ElicitationValueKind::Integer {
                AnswerValueType::Integer
            } else {
                AnswerValueType::Number
            }),
            minimum: number("minimum"),
            maximum: number("maximum"),
            ..AnswerRules::default()
        },
        ElicitationValueKind::MultiChoice => AnswerRules {
            min_items: count("minItems"),
            max_items: count("maxItems"),
            ..AnswerRules::default()
        },
        ElicitationValueKind::Boolean | ElicitationValueKind::Choice => AnswerRules::default(),
    };
    (!rules.is_empty()).then_some(rules)
}

/// The field's schema `default` as the card's prefilled answer, when it is one the card can show.
fn elicitation_default(
    kind: ElicitationValueKind,
    prop: &Value,
    options: &[String],
) -> Vec<String> {
    let Some(default) = prop.get("default") else {
        return Vec::new();
    };
    let values: Vec<String> = match (kind, default) {
        (ElicitationValueKind::Boolean, Value::Bool(flag)) => vec![flag.to_string()],
        (ElicitationValueKind::Integer, Value::Number(number)) => {
            // `2.0` is a whole number, so prefill it as `2`, which the integer check accepts.
            match number.as_f64() {
                Some(value)
                    if number.as_i64().is_none() && value.fract() == 0.0 && value.abs() < 9e15 =>
                {
                    vec![(value as i64).to_string()]
                }
                _ => vec![number.to_string()],
            }
        }
        (ElicitationValueKind::Number, Value::Number(number)) => vec![number.to_string()],
        (ElicitationValueKind::Text | ElicitationValueKind::Choice, Value::String(text)) => {
            vec![text.clone()]
        }
        (ElicitationValueKind::MultiChoice, Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect(),
        _ => Vec::new(),
    };
    let fits = values.iter().all(|value| {
        value.chars().count() <= MAX_DEFAULT_CHARS
            && redact_sensitive_text(value) == *value
            && (options.is_empty() || options.iter().any(|option| option == value))
    });
    if fits {
        values
    } else {
        Vec::new()
    }
}

fn elicitation_choice_options(schema: &Value) -> Vec<InteractiveQuestionOption> {
    if let Some(values) = schema.get("enum").and_then(Value::as_array) {
        let names = schema.get("enumNames").and_then(Value::as_array);
        return values
            .iter()
            .enumerate()
            .filter_map(|(idx, value)| {
                let id = value.as_str()?.to_string();
                let label = names
                    .and_then(|names| names.get(idx))
                    .and_then(Value::as_str)
                    .unwrap_or(&id)
                    .to_string();
                Some(InteractiveQuestionOption {
                    id,
                    label,
                    description: None,
                })
            })
            .collect();
    }
    schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    let id = entry.get("const")?.as_str()?.to_string();
                    let label = entry
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or(&id)
                        .to_string();
                    Some(InteractiveQuestionOption {
                        id,
                        label,
                        description: None,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Turns an MCP elicitation `requested_schema` into questions, in `property_order` where given.
pub fn elicitation_form(
    schema: &Value,
    property_order: &[String],
) -> (Vec<InteractiveQuestion>, Vec<ElicitationField>) {
    let Some(properties) = schema.get("properties").and_then(Value::as_object) else {
        return (Vec::new(), Vec::new());
    };
    let required: HashSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|names| names.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let mut names: Vec<&String> = property_order
        .iter()
        .filter(|name| properties.contains_key(name.as_str()))
        .collect();
    let mut rest: Vec<&String> = properties
        .keys()
        .filter(|name| !names.contains(name))
        .collect();
    rest.sort();
    names.extend(rest);

    // Past the cap only optional fields are left out: dropping a required one would let an
    // accept go out without it.
    let mut optional_left = MAX_ELICITATION_FIELDS.saturating_sub(
        names
            .iter()
            .filter(|name| required.contains(name.as_str()))
            .count(),
    );
    names.retain(|name| {
        if required.contains(name.as_str()) {
            return true;
        }
        let keep = optional_left > 0;
        optional_left = optional_left.saturating_sub(1);
        keep
    });

    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for name in names {
        let prop = &properties[name.as_str()];
        let declared = prop.get("type").and_then(Value::as_str).unwrap_or("string");
        let (kind, options) = match declared {
            "boolean" => (
                ElicitationValueKind::Boolean,
                vec![
                    InteractiveQuestionOption {
                        id: "true".into(),
                        label: "Yes".into(),
                        description: None,
                    },
                    InteractiveQuestionOption {
                        id: "false".into(),
                        label: "No".into(),
                        description: None,
                    },
                ],
            ),
            "number" => (ElicitationValueKind::Number, Vec::new()),
            "integer" => (ElicitationValueKind::Integer, Vec::new()),
            "array" => (
                ElicitationValueKind::MultiChoice,
                prop.get("items")
                    .map(elicitation_choice_options)
                    .unwrap_or_default(),
            ),
            _ => {
                let options = elicitation_choice_options(prop);
                if options.is_empty() {
                    (ElicitationValueKind::Text, options)
                } else {
                    (ElicitationValueKind::Choice, options)
                }
            }
        };
        let title = prop
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or(name.as_str());
        let prompt = match prop.get("description").and_then(Value::as_str) {
            Some(description) if !description.is_empty() => format!("{title}: {description}"),
            _ => title.to_string(),
        };
        let lower = format!("{name} {prompt}").to_ascii_lowercase();
        let is_secret = prop.get("format").and_then(Value::as_str) == Some("password")
            || is_sensitive_key(name)
            || is_sensitive_key(title)
            || [
                "password",
                "api key",
                "api_key",
                "apikey",
                "secret",
                "passphrase",
                "token",
                "private key",
                "access key",
                "credential",
                "authorization",
            ]
            .iter()
            .any(|word| lower.contains(word));
        let choice_ids: Vec<String> = options.iter().map(|option| option.id.clone()).collect();
        let choice_labels: Vec<String> =
            options.iter().map(|option| option.label.clone()).collect();
        let rules = elicitation_rules(kind, prop);
        let default_answers = if is_secret {
            Vec::new()
        } else {
            elicitation_default(kind, prop, &choice_ids)
        };
        questions.push(InteractiveQuestion {
            question_id: name.clone(),
            prompt: redact_sensitive_text(&prompt),
            allow_freeform: options.is_empty(),
            multi_select: kind == ElicitationValueKind::MultiChoice,
            options,
            is_secret,
            optional: !required.contains(name.as_str()),
            default_answers,
            rules: rules.clone(),
        });
        fields.push(ElicitationField {
            id: name.clone(),
            kind,
            required: required.contains(name.as_str()),
            options: choice_ids,
            option_labels: choice_labels,
            secret: is_secret,
            rules,
        });
    }
    (questions, fields)
}

/// Types each answer as the form's schema asks, leaving out optional fields left blank.
pub fn elicitation_content(
    fields: &[ElicitationField],
    answers: &BTreeMap<String, Vec<String>>,
) -> DriverResult<serde_json::Map<String, Value>> {
    let invalid = |message: String| DriverError::InvalidApprovalChoice(message);
    if let Some(unknown) = answers
        .keys()
        .find(|key| !fields.iter().any(|field| &field.id == *key))
    {
        return Err(invalid(format!("unknown elicitation field `{unknown}`")));
    }
    let mut content = serde_json::Map::new();
    for field in fields {
        let values: Vec<&str> = answers
            .get(&field.id)
            .map(|values| {
                values
                    .iter()
                    .filter(|value| !value.trim().is_empty())
                    .map(|raw| {
                        let raw = raw.as_str();
                        let value = if field.secret { raw } else { raw.trim() };
                        // An offered id is matched as sent, spaces included, then trimmed;
                        // a label stands for its option's id.
                        for candidate in [raw, value] {
                            if let Some(option) =
                                field.options.iter().find(|option| *option == candidate)
                            {
                                return option.as_str();
                            }
                        }
                        [raw, value]
                            .iter()
                            .find_map(|candidate| {
                                field
                                    .option_labels
                                    .iter()
                                    .position(|label| label == candidate)
                            })
                            .and_then(|idx| field.options.get(idx))
                            .map_or(value, String::as_str)
                    })
                    .collect()
            })
            .unwrap_or_default();
        if values.is_empty() {
            if field.required {
                return Err(invalid(format!(
                    "elicitation field `{}` is required",
                    field.id
                )));
            }
            continue;
        }
        if field.kind != ElicitationValueKind::MultiChoice && values.len() > 1 {
            return Err(invalid(format!(
                "elicitation field `{}` takes one value",
                field.id
            )));
        }
        if !field.options.is_empty() {
            if let Some(bad) = values
                .iter()
                .find(|value| !field.options.iter().any(|option| option == *value))
            {
                return Err(invalid(format!(
                    "`{bad}` was not offered for elicitation field `{}`",
                    field.id
                )));
            }
        }
        if let Some(rules) = &field.rules {
            let owned: Vec<String> = values.iter().map(|value| value.to_string()).collect();
            rules.check(&owned).map_err(|problem| {
                invalid(format!("elicitation field `{}` {problem}", field.id))
            })?;
        }
        let value = values[0];
        let typed = match field.kind {
            ElicitationValueKind::Text | ElicitationValueKind::Choice => json!(value),
            ElicitationValueKind::Boolean => json!(value == "true"),
            ElicitationValueKind::MultiChoice => json!(values),
            ElicitationValueKind::Integer => json!(value.parse::<i64>().map_err(|_| {
                invalid(format!(
                    "elicitation field `{}` needs a whole number",
                    field.id
                ))
            })?),
            ElicitationValueKind::Number => {
                let number = value
                    .parse::<f64>()
                    .ok()
                    .and_then(serde_json::Number::from_f64)
                    .ok_or_else(|| {
                        invalid(format!("elicitation field `{}` needs a number", field.id))
                    })?;
                Value::Number(number)
            }
        };
        content.insert(field.id.clone(), typed);
    }
    Ok(content)
}

/// The field names of an elicitation form in the order the raw frame lists them, read from the
/// `requestedSchema.properties` object under `params` (or `params.request`). A parsed `Value`
/// sorts object keys, so this is the only way to keep the server's field order.
pub fn schema_property_order(raw_frame: &str) -> Vec<String> {
    for path in [
        &["params", "requestedSchema", "properties"][..],
        &["params", "request", "requestedSchema", "properties"][..],
    ] {
        let mut out = None;
        let mut deserializer = serde_json::Deserializer::from_str(raw_frame);
        if serde::de::DeserializeSeed::deserialize(
            KeysAt {
                path,
                out: &mut out,
            },
            &mut deserializer,
        )
        .is_ok()
        {
            if let Some(keys) = out.filter(|keys: &Vec<String>| !keys.is_empty()) {
                return keys;
            }
        }
    }
    Vec::new()
}

/// Walks to the object at `path` and records its keys in order, skipping everything else.
struct KeysAt<'a> {
    path: &'a [&'a str],
    out: &'a mut Option<Vec<String>>,
}

impl<'de> serde::de::DeserializeSeed<'de> for KeysAt<'_> {
    type Value = ();

    fn deserialize<D: serde::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
        deserializer.deserialize_any(self)
    }
}

impl<'de> serde::de::Visitor<'de> for KeysAt<'_> {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("any JSON value")
    }

    fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
        use serde::de::IgnoredAny;
        let KeysAt { path, out } = self;
        if path.is_empty() {
            let mut keys = Vec::new();
            while let Some(key) = map.next_key::<String>()? {
                map.next_value::<IgnoredAny>()?;
                if keys.len() < MAX_ELICITATION_FIELDS * 4 {
                    keys.push(key);
                }
            }
            *out = Some(keys);
            return Ok(());
        }
        while let Some(key) = map.next_key::<String>()? {
            if key == path[0] && out.is_none() {
                map.next_value_seed(KeysAt {
                    path: &path[1..],
                    out: &mut *out,
                })?;
            } else {
                map.next_value::<IgnoredAny>()?;
            }
        }
        Ok(())
    }

    fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
        Ok(())
    }

    fn visit_bool<E>(self, _: bool) -> Result<(), E> {
        Ok(())
    }
    fn visit_i64<E>(self, _: i64) -> Result<(), E> {
        Ok(())
    }
    fn visit_u64<E>(self, _: u64) -> Result<(), E> {
        Ok(())
    }
    fn visit_f64<E>(self, _: f64) -> Result<(), E> {
        Ok(())
    }
    fn visit_str<E>(self, _: &str) -> Result<(), E> {
        Ok(())
    }
    fn visit_unit<E>(self) -> Result<(), E> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn answers(pairs: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
        pairs
            .iter()
            .map(|(key, values)| {
                (
                    key.to_string(),
                    values.iter().map(|value| value.to_string()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn schema_defaults_prefill_and_limits_carry_over() {
        let schema = json!({
            "type": "object",
            "properties": {
                "email": {"type": "string", "format": "email", "maxLength": 64, "default": "ada@example.com"},
                "count": {"type": "integer", "minimum": 1, "maximum": 5, "default": 2},
                "ratio": {"type": "number", "minimum": 0.5},
                "agree": {"type": "boolean", "default": true},
                "color": {"type": "string", "enum": ["red", "blue"], "default": "green"},
                "tags": {"type": "array", "items": {"enum": ["a", "b", "c"]}, "minItems": 1, "maxItems": 2, "default": ["a"]},
                "token": {"type": "string", "default": "abc"},
                "plain": {"type": "string"}
            },
            "required": ["email", "count"]
        });
        let (questions, fields) = elicitation_form(&schema, &[]);
        let question = |id: &str| questions.iter().find(|q| q.question_id == id).unwrap();
        assert_eq!(question("email").default_answers, vec!["ada@example.com"]);
        assert_eq!(
            question("email").rules,
            Some(AnswerRules {
                format: Some(AnswerFormat::Email),
                max_length: Some(64),
                ..Default::default()
            })
        );
        assert_eq!(question("count").default_answers, vec!["2"]);
        assert_eq!(
            question("count").rules,
            Some(AnswerRules {
                value_type: Some(AnswerValueType::Integer),
                minimum: Some(1.into()),
                maximum: Some(5.into()),
                ..Default::default()
            })
        );
        assert_eq!(
            question("ratio").rules.as_ref().unwrap().value_type,
            Some(AnswerValueType::Number)
        );
        assert_eq!(question("agree").default_answers, vec!["true"]);
        assert_eq!(question("agree").rules, None);
        // A default that isn't one of the offered choices is dropped.
        assert!(question("color").default_answers.is_empty());
        assert_eq!(question("tags").default_answers, vec!["a"]);
        assert_eq!(question("tags").rules.as_ref().unwrap().max_items, Some(2));
        // A secret field never shows a default.
        assert!(question("token").is_secret);
        assert!(question("token").default_answers.is_empty());
        assert!(question("plain").default_answers.is_empty());
        assert_eq!(question("plain").rules, None);
        assert!(fields
            .iter()
            .all(|field| field.rules == question(&field.id).rules));
    }

    #[test]
    fn answers_outside_the_limits_are_refused() {
        let schema = json!({
            "type": "object",
            "properties": {
                "email": {"type": "string", "format": "email"},
                "count": {"type": "integer", "minimum": 1, "maximum": 5},
                "tags": {"type": "array", "items": {"enum": ["a", "b", "c"]}, "maxItems": 2}
            },
            "required": ["count"]
        });
        let (_, fields) = elicitation_form(&schema, &[]);
        assert!(elicitation_content(&fields, &answers(&[("count", &["9"])])).is_err());
        assert!(elicitation_content(
            &fields,
            &answers(&[("count", &["3"]), ("email", &["nope"])])
        )
        .is_err());
        assert!(elicitation_content(
            &fields,
            &answers(&[("count", &["3"]), ("tags", &["a", "b", "c"])])
        )
        .is_err());
        let content = elicitation_content(
            &fields,
            &answers(&[
                ("count", &["3"]),
                ("email", &[" ada@example.com "]),
                ("tags", &["a", "c"]),
            ]),
        )
        .unwrap();
        assert_eq!(
            Value::Object(content),
            json!({"count": 3, "email": "ada@example.com", "tags": ["a", "c"]})
        );
    }

    #[test]
    fn labels_secrets_and_whole_number_defaults() {
        let schema = json!({
            "type": "object",
            "properties": {
                "color": {"type": "string", "enum": ["r", "b"], "enumNames": ["Red", "Blue"]},
                "password": {"type": "string", "format": "password"},
                "count": {"type": "integer", "default": 2.0}
            },
            "required": ["color", "password"]
        });
        let (questions, fields) = elicitation_form(&schema, &[]);
        let count = questions.iter().find(|q| q.question_id == "count").unwrap();
        assert_eq!(count.default_answers, vec!["2"]);
        let content = elicitation_content(
            &fields,
            &answers(&[
                ("color", &["Blue"]),
                ("password", &[" pa ss "]),
                ("count", &["2"]),
            ]),
        )
        .unwrap();
        // The label is sent as its option's id, and the password keeps its spaces.
        assert_eq!(
            Value::Object(content),
            json!({"color": "b", "password": " pa ss ", "count": 2})
        );
        // A password of only spaces is still blank.
        assert!(elicitation_content(
            &fields,
            &answers(&[("color", &["r"]), ("password", &["  "])])
        )
        .is_err());
    }

    #[test]
    fn key_and_credential_fields_are_secret() {
        let schema = json!({
            "type": "object",
            "properties": {
                "apiKey": {"type": "string", "default": "k"},
                "authorization": {"type": "string"},
                "private_key": {"type": "string"},
                "awsAccess": {"type": "string", "title": "AWS access key"},
                "name": {"type": "string", "default": "Ada"}
            }
        });
        let (questions, fields) = elicitation_form(&schema, &[]);
        for id in ["apiKey", "authorization", "private_key", "awsAccess"] {
            let question = questions.iter().find(|q| q.question_id == id).unwrap();
            assert!(question.is_secret, "{id}");
            assert!(question.default_answers.is_empty(), "{id}");
            assert!(fields.iter().find(|f| f.id == id).unwrap().secret, "{id}");
        }
        let name = questions.iter().find(|q| q.question_id == "name").unwrap();
        assert!(!name.is_secret);
    }

    #[test]
    fn oversized_forms_keep_every_required_field() {
        let mut properties = serde_json::Map::new();
        for idx in 0..40 {
            properties.insert(format!("f{idx:02}"), json!({"type": "string"}));
        }
        let schema = json!({"type": "object", "properties": properties, "required": ["f35"]});
        let (questions, fields) = elicitation_form(&schema, &[]);
        assert_eq!(questions.len(), MAX_ELICITATION_FIELDS);
        assert!(fields
            .iter()
            .any(|field| field.id == "f35" && field.required));
        // The required field can't be skipped, so an incomplete accept is refused.
        assert!(elicitation_content(&fields, &answers(&[])).is_err());
    }

    #[test]
    fn offered_ids_with_spaces_are_sent_as_offered() {
        let schema = json!({
            "type": "object",
            "properties": {"color": {"type": "string", "enum": [" blue ", "red"]}},
            "required": ["color"]
        });
        let (_, fields) = elicitation_form(&schema, &[]);
        let content = elicitation_content(&fields, &answers(&[("color", &[" blue "])])).unwrap();
        assert_eq!(Value::Object(content), json!({"color": " blue "}));
        let content = elicitation_content(&fields, &answers(&[("color", &[" red "])])).unwrap();
        assert_eq!(Value::Object(content), json!({"color": "red"}));
    }

    #[test]
    fn property_order_comes_from_the_raw_frame() {
        let raw = r#"{"id":3,"method":"mcpServer/elicitation/request","params":{"threadId":"t",
            "requestedSchema":{"type":"object","properties":{"zeta":{"type":"string"},
            "alpha":{"type":"string","properties":{"inner":{}}},"mid":{"type":"number"}}}}}"#;
        assert_eq!(schema_property_order(raw), vec!["zeta", "alpha", "mid"]);
        let nested = r#"{"params":{"request":{"requestedSchema":{"properties":{"b":{},"a":{}}}}}}"#;
        assert_eq!(schema_property_order(nested), vec!["b", "a"]);
        assert!(schema_property_order(r#"{"params":{"message":"hi"}}"#).is_empty());
        assert!(schema_property_order("not json").is_empty());
        let schema: Value =
            serde_json::from_str::<Value>(raw).unwrap()["params"]["requestedSchema"].clone();
        let order = schema_property_order(raw);
        let (questions, _) = elicitation_form(&schema, &order);
        let ids: Vec<&str> = questions.iter().map(|q| q.question_id.as_str()).collect();
        assert_eq!(ids, vec!["zeta", "alpha", "mid"]);
    }
}
