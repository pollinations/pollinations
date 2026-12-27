//! Port of `apps/agents/nomic-player/agent.ts`: a Nomic game judge. Jev votes
//! on the player's proposal, then a writer model defends the verdict in a
//! playful fox-herald voice. Throws (`Err`) on empty input or invalid votes.

use crate::http::{js_template_string, output_text, post_json, Pollinations, Request, Response};
use serde_json::{json, Value};

const WRITER_MODEL: &str = "openai/gpt-5.4-nano";

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// `String(value ?? "")` for a text part's `text` field.
fn part_text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(other) => js_template_string(other),
    }
}

fn message_text(message: &Value) -> String {
    match message.get("content") {
        Some(Value::String(content)) => content.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .map(|part| {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    part_text(part.get("text"))
                } else {
                    String::new()
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

/// The proposal text: chat messages joined by newlines, or the plain input.
fn user_text(body: &Value) -> String {
    if let Some(messages) = body.get("messages").and_then(Value::as_array) {
        return messages
            .iter()
            .map(message_text)
            .collect::<Vec<_>>()
            .join("\n");
    }
    // `typeof input === "string" ? input : JSON.stringify(input ?? "")`.
    match body.get("input") {
        Some(Value::String(input)) => input.clone(),
        None | Some(Value::Null) => "\"\"".to_string(),
        Some(value) => value.to_string(),
    }
}

fn is_chat(body: &Value) -> bool {
    body.get("messages").is_some_and(Value::is_array)
}

/// Jev votes yes/no on the proposal; the vote must be well-formed and
/// consistent before the writer is called.
fn jev_vote(pollinations: &dyn Pollinations, proposal: &str) -> Result<(String, Value), String> {
    let body = json!({
        "state": proposal,
        "questions": {
            "vote": {
                "type": "choice",
                "instructions": "Should this Nomic proposal pass? Vote yes only if it is clear, fun, and keeps the game balanced.",
                "criteria": {
                    "yes": "Clear, fun proposal that keeps the game balanced",
                    "no": "Unclear, boring, or unbalancing proposal"
                }
            }
        }
    });
    let response = pollinations.call(
        "/alpha/decisions",
        Some(post_json(&[("content-type", "application/json")], &body)),
    )?;
    if !response.is_ok() {
        return Err(format!("Jev request failed ({})", response.status));
    }
    let data = response.json_body()?;
    let vote = data.pointer("/answers/vote");
    let choice = vote
        .and_then(|vote| vote.get("choice"))
        .and_then(Value::as_str);
    let probabilities = vote.and_then(|vote| vote.get("probabilities"));

    let valid = match (choice, probabilities) {
        (Some(choice @ ("yes" | "no")), Some(Value::Object(probabilities))) => {
            let mut keys: Vec<&str> = probabilities.keys().map(String::as_str).collect();
            keys.sort();
            let keys_ok = keys == ["no", "yes"];
            let yes = probabilities.get("yes").and_then(Value::as_f64);
            let no = probabilities.get("no").and_then(Value::as_f64);
            let numbers_ok = [yes, no].iter().all(|probability| {
                probability.is_some_and(|p| p.is_finite() && (0.0..=1.0).contains(&p))
            });
            let (yes, no) = match (yes, no) {
                (Some(yes), Some(no)) => (yes, no),
                _ => (f64::NAN, f64::NAN),
            };
            let sum_ok = (yes + no - 1.0).abs() <= 0.02;
            let (chosen, other) = if choice == "yes" {
                (yes, no)
            } else {
                (no, yes)
            };
            keys_ok && numbers_ok && sum_ok && chosen >= other
        }
        _ => false,
    };
    if !valid {
        return Err("Jev returned an invalid vote".to_string());
    }
    Ok((
        choice.expect("validated above").to_string(),
        probabilities.expect("validated above").clone(),
    ))
}

/// The writer model defends the verdict; its text and usage are returned.
fn write_argument(
    pollinations: &dyn Pollinations,
    proposal: &str,
    choice: &str,
    probabilities: &Value,
) -> Result<(String, Value), String> {
    let probs = probabilities
        .as_object()
        .expect("validated probabilities object")
        .iter()
        .map(|(key, value)| format!("{key}={}", js_template_string(value)))
        .collect::<Vec<_>>()
        .join(", ");
    let body = json!({
        "model": WRITER_MODEL,
        "store": false,
        "input": format!(
            "A Nomic judge voted {choice} (probabilities: {probs}) on this proposal:\n{proposal}\nWrite a 2-3 sentence herald's argument defending that verdict, in a playful fox-herald voice."
        ),
    });
    let response = pollinations.call(
        "/v1/responses",
        Some(post_json(&[("content-type", "application/json")], &body)),
    )?;
    if !response.is_ok() {
        return Err(format!("Writer model request failed ({})", response.status));
    }
    let data = response.json_body()?;
    let text = output_text(&data);
    if text.is_empty() {
        return Err("Writer model returned no text".to_string());
    }
    Ok((text, data.get("usage").cloned().unwrap_or(Value::Null)))
}

fn envelope(trace: &str, usage: &Value, now: i64) -> Value {
    let created = now / 1000;
    json!({
        "id": format!("resp_nomic_{created}"),
        "object": "response",
        "created": created,
        "model": "nomic-player",
        "status": "completed",
        "trace": trace,
        "usage": if usage.is_null() {
            json!({ "input_tokens": 0, "output_tokens": 0, "total_tokens": 0 })
        } else {
            usage.clone()
        }
    })
}

fn json_response(body: Value) -> Response {
    Response {
        status: 200,
        body: body.to_string(),
        headers: vec![("content-type".to_string(), "application/json".to_string())],
    }
}

fn chat_response(trace: &str, argument: &str, usage: &Value, now: i64) -> Response {
    json_response(json!({
        "id": format!("chatcmpl_nomic_{now}"),
        "object": "chat.completion",
        "created": now / 1000,
        "model": "nomic-player",
        "choices": [
            {
                "index": 0,
                "message": {
                    "role": "assistant",
                    "content": format!("{trace}\n{argument}")
                },
                "finish_reason": "stop"
            }
        ],
        "usage": if usage.is_null() {
            json!({ "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 })
        } else {
            usage.clone()
        }
    }))
}

fn responses_response(trace: &str, argument: &str, usage: &Value, now: i64) -> Response {
    let mut body = envelope(trace, usage, now)
        .as_object()
        .cloned()
        .unwrap_or_default();
    body.insert(
        "output".into(),
        json!([
            {
                "type": "message",
                "role": "assistant",
                "content": [
                    { "type": "output_text", "text": format!("{trace}\n{argument}") }
                ]
            }
        ]),
    );
    json_response(Value::Object(body))
}

pub fn agent(request: &Request, pollinations: &dyn Pollinations) -> Result<Response, String> {
    let body = request.json()?;
    let proposal = user_text(&body).trim().to_string();
    if proposal.is_empty() {
        return Err("Empty proposal text".to_string());
    }

    let (choice, probabilities) = jev_vote(pollinations, &proposal)?;
    let (text, usage) = write_argument(pollinations, &proposal, &choice, &probabilities)?;
    let trace = format!("[nomic-player: jev voted {choice} {}]", probabilities);

    let now = now_millis();
    Ok(if is_chat(&body) {
        chat_response(&trace, &text, &usage, now)
    } else {
        responses_response(&trace, &text, &usage, now)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handlers::testing::MockPollinations;

    fn valid_vote() -> Value {
        json!({
            "answers": {
                "vote": { "choice": "yes", "probabilities": { "yes": 0.61, "no": 0.39 } }
            }
        })
    }

    fn writer() -> Value {
        json!({
            "output": [
                { "content": [{ "type": "output_text", "text": "The fox votes yes." }] }
            ],
            "usage": { "input_tokens": 10, "output_tokens": 5, "total_tokens": 15 }
        })
    }

    fn run(vote: Value, messages: bool) -> (Result<Response, String>, Vec<String>) {
        let vote_for_mock = vote.clone();
        let pollinations = MockPollinations::new(move |path, _| {
            if path == "/alpha/decisions" {
                Ok(Response::json(200, &vote_for_mock))
            } else {
                Ok(Response::json(200, &writer()))
            }
        });
        let body = if messages {
            json!({ "messages": [{ "role": "user", "content": "A fair rule" }] })
        } else {
            json!({ "input": "A fair rule" })
        };
        let result = agent(&Request::new(&body.to_string()), &pollinations);
        let calls = pollinations
            .recorded()
            .into_iter()
            .map(|call| call.path)
            .collect();
        (result, calls)
    }

    #[test]
    fn valid_je_votes_reach_the_writer_on_both_response_shapes() {
        for messages in [false, true] {
            let (result, calls) = run(valid_vote(), messages);
            assert_eq!(calls, vec!["/alpha/decisions", "/v1/responses"]);
            let response = result.unwrap();
            assert_eq!(response.status, 200);
            assert!(response.body.contains("jev voted yes"));
            assert!(response.body.contains("The fox votes yes."));
            let body: Value = serde_json::from_str(&response.body).unwrap();
            if messages {
                assert_eq!(body["object"], "chat.completion");
                assert_eq!(
                    body["choices"][0]["message"]["content"]
                        .as_str()
                        .unwrap()
                        .contains("jev voted yes"),
                    true
                );
                assert_eq!(
                    body["usage"],
                    json!({ "input_tokens": 10, "output_tokens": 5, "total_tokens": 15 })
                );
            } else {
                assert_eq!(body["object"], "response");
                assert_eq!(body["status"], "completed");
                assert_eq!(body["model"], "nomic-player");
                assert!(body["trace"].as_str().unwrap().contains("jev voted yes"));
                assert_eq!(
                    body["output"][0]["content"][0]["text"]
                        .as_str()
                        .unwrap()
                        .contains("The fox votes yes."),
                    true
                );
            }
        }
    }

    #[test]
    fn the_writer_request_defends_the_recorded_verdict() {
        let pollinations = MockPollinations::new(|path, _| {
            if path == "/alpha/decisions" {
                Ok(Response::json(200, &valid_vote()))
            } else {
                Ok(Response::json(200, &writer()))
            }
        });
        agent(&Request::new(r#"{"input": "A fair rule"}"#), &pollinations).unwrap();
        let calls = pollinations.recorded();
        let writer_body = calls[1].init.as_ref().unwrap().body_json().unwrap();
        assert_eq!(writer_body["model"], WRITER_MODEL);
        assert_eq!(writer_body["store"], false);
        let input = writer_body["input"].as_str().unwrap();
        assert!(input.contains("voted yes (probabilities: yes=0.61, no=0.39)"));
        assert!(input.contains("A fair rule"));
    }

    #[test]
    fn malformed_or_inconsistent_votes_fail_before_the_writer() {
        for vote in [
            json!({}),
            json!({ "answers": { "vote": { "choice": "unknown", "probabilities": { "yes": 0.6, "no": 0.4 } } } }),
            json!({ "answers": { "vote": { "choice": "yes", "probabilities": { "yes": 1 } } } }),
            json!({ "answers": { "vote": { "choice": "yes", "probabilities": { "yes": 0.6, "no": 0.4, "maybe": 0 } } } }),
            json!({ "answers": { "vote": { "choice": "yes", "probabilities": { "yes": "0.6", "no": 0.4 } } } }),
            json!({ "answers": { "vote": { "choice": "yes", "probabilities": { "yes": -0.1, "no": 1.1 } } } }),
            json!({ "answers": { "vote": { "choice": "yes", "probabilities": { "yes": 0.2, "no": 0.2 } } } }),
            json!({ "answers": { "vote": { "choice": "yes", "probabilities": { "yes": 0.4, "no": 0.6 } } } }),
        ] {
            let (result, calls) = run(vote.clone(), false);
            assert!(result.is_err(), "accepted vote {vote}");
            assert_eq!(calls, vec!["/alpha/decisions"]);
        }
    }

    #[test]
    fn empty_proposals_and_upstream_failures_throw() {
        let pollinations = MockPollinations::new(|_, _| {
            panic!("no upstream call expected for an empty proposal");
        });
        for body in [r#"{"input": ""}"#, r#"{"input": "   "}"#] {
            assert_eq!(
                agent(&Request::new(body), &pollinations).unwrap_err(),
                "Empty proposal text"
            );
        }

        // An absent input becomes JSON.stringify("") — the two-character
        // string `""` — which is a non-empty proposal and reaches Jev.
        let pollinations = MockPollinations::new(|path, init| {
            if path == "/alpha/decisions" {
                let body = init.unwrap().body_json().unwrap();
                assert_eq!(body["state"], "\"\"");
                return Ok(Response::json(200, &valid_vote()));
            }
            Ok(Response::json(200, &writer()))
        });
        agent(&Request::new(r#"{}"#), &pollinations).unwrap();

        // A failed Jev request throws before the writer.
        let pollinations = MockPollinations::new(|_, _| {
            Ok(Response::json(503, &json!({ "error": "overloaded" })))
        });
        assert_eq!(
            agent(&Request::new(r#"{"input": "A fair rule"}"#), &pollinations).unwrap_err(),
            "Jev request failed (503)"
        );
        assert_eq!(pollinations.recorded().len(), 1);

        // A writer response without text throws.
        let pollinations = MockPollinations::new(|path, _| {
            if path == "/alpha/decisions" {
                Ok(Response::json(200, &valid_vote()))
            } else {
                Ok(Response::json(200, &json!({ "output": [] })))
            }
        });
        assert_eq!(
            agent(&Request::new(r#"{"input": "A fair rule"}"#), &pollinations).unwrap_err(),
            "Writer model returned no text"
        );
    }

    #[test]
    fn chat_messages_become_the_proposal() {
        let pollinations = MockPollinations::new(|path, init| {
            if path == "/alpha/decisions" {
                let body = init.unwrap().body_json().unwrap();
                // Non-text parts join as empty strings: "Second  line".
                assert_eq!(body["state"], "First line\nSecond  line");
                return Ok(Response::json(200, &valid_vote()));
            }
            Ok(Response::json(200, &writer()))
        });
        let body = json!({
            "messages": [
                { "role": "user", "content": "First line" },
                {
                    "role": "user",
                    "content": [
                        { "type": "text", "text": "Second" },
                        { "type": "image_url", "image_url": "https://example.com/x.png" },
                        { "type": "text", "text": "line" }
                    ]
                }
            ]
        });
        // Non-text parts contribute an empty string, so the join keeps the
        // double space exactly like the script's `.join(" ")`.
        let response = agent(&Request::new(&body.to_string()), &pollinations).unwrap();
        let body: Value = serde_json::from_str(&response.body).unwrap();
        assert_eq!(body["object"], "chat.completion");
    }
}
