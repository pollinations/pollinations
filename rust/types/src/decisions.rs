use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{require, Field, JsonObject, ValidationResult};

pub const DEFAULT_DECISION_MODEL: &str = "typesafe/jev-1.14";

/// Any JSON string, object, or array accepted by the decision API.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DecisionContent {
    String(String),
    Object(JsonObject),
    Array(Vec<Value>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChoiceQuestionType {
    #[serde(rename = "choice")]
    Choice,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScoreQuestionType {
    #[serde(rename = "score")]
    Score,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NoulQuestionType {
    #[serde(rename = "noul")]
    Noul,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChoiceQuestion {
    #[serde(rename = "type")]
    pub r#type: ChoiceQuestionType,
    pub instructions: DecisionContent,
    pub criteria: BTreeMap<String, Option<DecisionContent>>,
}

impl ChoiceQuestion {
    pub fn validate(&self) -> ValidationResult {
        require(
            !self.criteria.is_empty(),
            "Choice criteria must contain at least one option.",
        )?;
        require(
            self.criteria.len() <= 255,
            "Choice criteria can contain at most 255 options.",
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScoreQuestion {
    #[serde(rename = "type")]
    pub r#type: ScoreQuestionType,
    pub instructions: DecisionContent,
    pub criteria: Vec<DecisionContent>,
}

impl ScoreQuestion {
    pub fn validate(&self) -> ValidationResult {
        require(
            (2..=10).contains(&self.criteria.len()),
            "Score criteria must contain between 2 and 10 levels.",
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NoulCriteria {
    #[serde(rename = "true", default, skip_serializing_if = "Field::is_undefined")]
    pub true_: Field<DecisionContent>,
    #[serde(rename = "false", default, skip_serializing_if = "Field::is_undefined")]
    pub false_: Field<DecisionContent>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NoulQuestion {
    #[serde(rename = "type")]
    pub r#type: NoulQuestionType,
    pub instructions: DecisionContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub criteria: Option<NoulCriteria>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DecisionQuestion {
    Choice(ChoiceQuestion),
    Score(ScoreQuestion),
    Noul(NoulQuestion),
}

impl DecisionQuestion {
    pub fn validate(&self) -> ValidationResult {
        match self {
            Self::Choice(question) => question.validate(),
            Self::Score(question) => question.validate(),
            Self::Noul(_) => Ok(()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateDecisionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub state: DecisionContent,
    pub questions: BTreeMap<String, DecisionQuestion>,
}

impl CreateDecisionRequest {
    pub fn validate(&self) -> ValidationResult {
        require(
            !self.questions.is_empty(),
            "questions must contain at least one question",
        )?;
        for question in self.questions.values() {
            question.validate()?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ChoiceAnswerType {
    #[serde(rename = "choice")]
    Choice,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScoreAnswerType {
    #[serde(rename = "score")]
    Score,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NoulAnswerType {
    #[serde(rename = "noul")]
    Noul,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChoiceAnswer {
    #[serde(rename = "type")]
    pub r#type: ChoiceAnswerType,
    pub choice: String,
    pub probabilities: BTreeMap<String, f64>,
    pub confidence: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScoreAnswer {
    #[serde(rename = "type")]
    pub r#type: ScoreAnswerType,
    pub score: f64,
    pub legend: JsonObject,
    pub probabilities: BTreeMap<String, f64>,
    pub confidence: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NoulAnswer {
    #[serde(rename = "type")]
    pub r#type: NoulAnswerType,
    pub noul: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DecisionAnswer {
    Choice(ChoiceAnswer),
    Score(ScoreAnswer),
    Noul(NoulAnswer),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DecisionUsage {
    pub input_tokens: f64,
    pub output_tokens: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CreateDecisionResponse {
    pub id: String,
    pub model: String,
    pub provider: String,
    pub answers: BTreeMap<String, DecisionAnswer>,
    pub usage: DecisionUsage,
}

/// Native SDK names for the same decision wire contract.
pub type DecisionOptions = CreateDecisionRequest;
pub type DecisionResponse = CreateDecisionResponse;

#[cfg(test)]
mod tests {
    use super::*;

    fn choice(criteria: BTreeMap<String, Option<DecisionContent>>) -> DecisionQuestion {
        DecisionQuestion::Choice(ChoiceQuestion {
            r#type: ChoiceQuestionType::Choice,
            instructions: DecisionContent::String("Which?".into()),
            criteria,
        })
    }

    #[test]
    fn decision_request_serializes_tagged_questions() {
        let mut criteria = BTreeMap::new();
        criteria.insert("yes".into(), Some(DecisionContent::String("Yes".into())));
        let request = CreateDecisionRequest {
            model: None,
            state: DecisionContent::String("state".into()),
            questions: BTreeMap::from([("question".into(), choice(criteria))]),
        };
        request.validate().unwrap();
        let json = serde_json::to_value(&request).unwrap();
        assert_eq!(json["questions"]["question"]["type"], "choice");
        assert!(json.get("model").is_none());
        let decoded: CreateDecisionRequest = serde_json::from_value(json).unwrap();
        decoded.validate().unwrap();
    }

    #[test]
    fn decision_constraints_are_enforced() {
        let empty = CreateDecisionRequest {
            model: None,
            state: DecisionContent::String("state".into()),
            questions: BTreeMap::new(),
        };
        assert!(empty.validate().is_err());

        let question = choice(BTreeMap::new());
        assert!(question.validate().is_err());

        let score = DecisionQuestion::Score(ScoreQuestion {
            r#type: ScoreQuestionType::Score,
            instructions: DecisionContent::String("Rate".into()),
            criteria: vec![DecisionContent::String("low".into())],
        });
        assert!(score.validate().is_err());
    }

    #[test]
    fn nullable_noul_criteria_keep_null_distinct_from_omitted() {
        let question: NoulQuestion = serde_json::from_str(
            r#"{"type":"noul","instructions":" proposition ","criteria":{"true":null}}"#,
        )
        .unwrap();
        let criteria = question.criteria.as_ref().unwrap();
        assert!(!criteria.true_.is_undefined());
        assert!(matches!(&criteria.true_, Field::Null));
        assert!(criteria.false_.is_undefined());
        let json = serde_json::to_value(&question).unwrap();
        assert!(json["criteria"].get("true").is_some());
        assert!(json["criteria"].get("false").is_none());
    }
}
