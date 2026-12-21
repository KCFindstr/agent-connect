use std::collections::{BTreeMap, HashSet};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::error::{CoreError, CoreResult, RejectionCode};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ActionTarget {
    Seat { seat_id: String },
    Family { family: String },
    Lead {},
    ProjectTalk {},
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionStep {
    pub target: ActionTarget,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub wait_for_previous: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionInput {
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub default_value: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionBrokenReason {
    SeatMissing,
    FamilyMissing,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionState {
    Ok,
    Broken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionRunState {
    Running,
    Succeeded,
    Failed,
    Stopped,
    Interrupted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionRun {
    pub run_id: String,
    pub action_id: String,
    pub project_id: String,
    pub state: ActionRunState,
    pub steps_sent: usize,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub operation_ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectAction {
    pub id: String,
    pub project_id: String,
    pub name: String,
    pub icon: Option<String>,
    pub steps: Vec<ActionStep>,
    pub inputs: Vec<ActionInput>,
    pub state: ActionState,
    pub broken_reason: Option<ActionBrokenReason>,
    pub revision: i64,
    pub position: i64,
    pub last_run: Option<ActionRun>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SaveProjectAction {
    pub id: Option<String>,
    pub expected_revision: Option<i64>,
    pub project_id: String,
    pub name: String,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub icon: Option<String>,
    pub steps: Vec<ActionStep>,
    pub inputs: Vec<ActionInput>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunProjectAction {
    pub id: String,
    pub inputs: BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectActionRunsQuery {
    pub action_id: String,
    pub cursor: Option<String>,
    pub limit: Option<u32>,
}

impl SaveProjectAction {
    // Only the `sqlite` store calls this and the input helpers below.
    #[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
    pub(crate) fn validate(&mut self) -> CoreResult<()> {
        self.name = self.name.trim().to_owned();
        if !(1..=60).contains(&self.name.chars().count()) {
            return Err(invalid("Quest name must contain 1 to 60 characters"));
        }
        if self
            .icon
            .as_ref()
            .is_some_and(|icon| icon.chars().count() > 32)
        {
            return Err(invalid("Quest icon can have at most 32 characters"));
        }
        if !(1..=12).contains(&self.steps.len()) {
            return Err(invalid("A quest must have between 1 and 12 steps"));
        }
        if self.inputs.len() > 6 {
            return Err(invalid("A quest can have at most six inputs"));
        }
        let mut keys = HashSet::new();
        for input in &self.inputs {
            if !valid_key(&input.key) || !keys.insert(input.key.to_ascii_lowercase()) {
                return Err(invalid("Input keys must be unique, start with a letter, and contain at most 32 letters, digits or underscores"));
            }
            if input.label.chars().count() > 40 || input.default_value.chars().count() > 2000 {
                return Err(invalid(
                    "Input labels allow up to 40 characters and defaults up to 2000",
                ));
            }
        }
        for step in &self.steps {
            if let ActionTarget::Seat { seat_id: target }
            | ActionTarget::Family { family: target } = &step.target
            {
                if target.chars().count() > 128 {
                    return Err(invalid(
                        "Quest seat and family targets can have at most 128 characters",
                    ));
                }
            }
            if !(1..=8000).contains(&step.text.chars().count()) {
                return Err(invalid("Step text must contain 1 to 8000 characters"));
            }
        }
        self.steps[0].wait_for_previous = false;
        Ok(())
    }
}

#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
fn valid_key(key: &str) -> bool {
    let mut bytes = key.bytes();
    (1..=32).contains(&key.len())
        && bytes.next().is_some_and(|byte| byte.is_ascii_alphabetic())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
pub(crate) fn input_values<'a>(
    inputs: &'a [ActionInput],
    provided: &'a BTreeMap<String, String>,
) -> CoreResult<BTreeMap<&'a str, &'a str>> {
    let mut values = inputs
        .iter()
        .map(|input| (input.key.as_str(), input.default_value.as_str()))
        .collect::<BTreeMap<_, _>>();
    for (key, value) in provided {
        let Some(slot) = values.get_mut(key.as_str()) else {
            return Err(invalid("Unknown quest input key"));
        };
        if value.chars().count() > 2000 {
            return Err(invalid(
                "A quest input value can have at most 2000 characters",
            ));
        }
        *slot = value;
    }
    Ok(values)
}

#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
pub(crate) fn expand(text: &str, values: &BTreeMap<&str, &str>) -> String {
    let mut output = String::with_capacity(text.len());
    let mut tail = text;
    while let Some((before, token)) = tail.split_once("{{") {
        output.push_str(before);
        if let Some((key, after)) = token.split_once("}}") {
            if let Some(value) = values.get(key) {
                output.push_str(value);
                tail = after;
                continue;
            }
        }
        output.push_str("{{");
        tail = token;
    }
    output.push_str(tail);
    output
}

#[cfg_attr(not(feature = "sqlite"), allow(dead_code))]
fn invalid(message: &str) -> CoreError {
    CoreError::rejected(RejectionCode::InvalidInput, message)
}
