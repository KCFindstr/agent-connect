//! MCP elicitation forms: questions built from a `requested_schema`, and the typed answers
//! sent back. Shared by the Claude and Codex drivers.

use std::collections::{BTreeMap, HashSet};

use acr_core::redaction::redact_sensitive_text;
use acr_core::runtime::{InteractiveQuestion, InteractiveQuestionOption};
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
}

pub const MAX_ELICITATION_FIELDS: usize = 32;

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

    let mut questions = Vec::new();
    let mut fields = Vec::new();
    for name in names.into_iter().take(MAX_ELICITATION_FIELDS) {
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
            || [
                "password",
                "api key",
                "api_key",
                "secret",
                "passphrase",
                "token",
            ]
            .iter()
            .any(|word| lower.contains(word));
        let choice_ids: Vec<String> = options.iter().map(|option| option.id.clone()).collect();
        questions.push(InteractiveQuestion {
            question_id: name.clone(),
            prompt: redact_sensitive_text(&prompt),
            allow_freeform: options.is_empty(),
            multi_select: kind == ElicitationValueKind::MultiChoice,
            options,
            is_secret,
            optional: !required.contains(name.as_str()),
        });
        fields.push(ElicitationField {
            id: name.clone(),
            kind,
            required: required.contains(name.as_str()),
            options: choice_ids,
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
                    .map(|value| value.trim())
                    .filter(|value| !value.is_empty())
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
