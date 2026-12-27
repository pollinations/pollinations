use std::{collections::BTreeMap, time::Duration};

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use futures_util::{SinkExt, StreamExt};
use pollinations_sdk::*;
use serde_json::{json, Value};
use tokio::{
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use tokio_tungstenite::{
    accept_async,
    tungstenite::{
        protocol::{frame::coding::CloseCode, CloseFrame},
        Message,
    },
    WebSocketStream,
};

async fn next_text(socket: &mut WebSocketStream<TcpStream>) -> String {
    let message = socket.next().await.unwrap().unwrap();
    match message {
        Message::Text(text) => text,
        other => panic!("expected text frame, got {other:?}"),
    }
}

async fn realtime_server() -> (String, JoinHandle<Vec<String>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = accept_async(stream).await.unwrap();
        let mut messages = vec![next_text(&mut socket).await];
        // Wait for the client event before producing events, so subscriptions
        // are registered deterministically.
        messages.push(next_text(&mut socket).await);
        for invalid in ["not json", "{}", "{\"type\":3}"] {
            socket
                .send(Message::Text(invalid.to_string()))
                .await
                .unwrap();
        }
        socket
            .send(Message::Text(
                json!({"type": "response.done", "response": {"id": "r1"}}).to_string(),
            ))
            .await
            .unwrap();
        socket
            .send(Message::Text(
                json!({"type": "error", "error": {"message": "no"}}).to_string(),
            ))
            .await
            .unwrap();
        socket
            .send(Message::Close(Some(CloseFrame {
                code: CloseCode::Normal,
                reason: "done".into(),
            })))
            .await
            .unwrap();
        messages
    });
    (format!("ws://{address}"), task)
}

async fn realtime_close_server() -> (String, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = accept_async(stream).await.unwrap();
        let message = socket.next().await.unwrap().unwrap();
        assert!(matches!(message, Message::Close(_)));
        let _ = socket.close(None).await;
    });
    (format!("ws://{address}"), task)
}

#[tokio::test]
async fn realtime_session_exchanges_events_and_closes() {
    let (base_url, server) = realtime_server().await;
    let session = connect_realtime(RealtimeOptions {
        api_key: Some("sk_test".to_string()),
        base_url: Some(base_url),
        session: Some(JsonObject::from_iter([
            ("type".to_string(), json!("realtime")),
            ("instructions".to_string(), json!("Be concise")),
        ])),
        ..Default::default()
    })
    .await
    .unwrap();
    let mut subscription = session.subscribe();
    session
        .send(RealtimeEvent::new("response.create"))
        .await
        .unwrap();

    let first = session.next_event().await.unwrap();
    assert_eq!(first.r#type, "response.done");
    assert_eq!(first.extra["response"]["id"], "r1");
    let second = session.next_event().await.unwrap();
    assert_eq!(second.r#type, "error");
    assert_eq!(subscription.recv().await.unwrap(), first);
    assert_eq!(subscription.recv().await.unwrap(), second);

    let closed = session.closed().await;
    assert_eq!(closed.code, 1000);
    assert_eq!(closed.reason, "done");
    assert!(!session.is_open());
    let error = session
        .send(RealtimeEvent::new("response.create"))
        .await
        .unwrap_err();
    assert_eq!(error.code, "REALTIME_CLOSED");
    session.close().await;

    let messages = server.await.unwrap();
    assert_eq!(messages.len(), 2);
    let initial: Value = serde_json::from_str(&messages[0]).unwrap();
    assert_eq!(initial["type"], "session.update");
    assert_eq!(initial["session"]["instructions"], "Be concise");
    let client_event: Value = serde_json::from_str(&messages[1]).unwrap();
    assert_eq!(client_event["type"], "response.create");
}

#[test]
fn realtime_urls_and_pcm_helpers_cover_native_contract() {
    let options = RealtimeOptions {
        api_key: Some("sk_test".to_string()),
        base_url: Some("http://localhost:8788/api/".to_string()),
        ..Default::default()
    };
    let parsed = url::Url::parse(&realtime_url(&options).unwrap()).unwrap();
    assert_eq!(parsed.scheme(), "ws");
    assert_eq!(parsed.path(), "/api/v1/realtime");
    let query: BTreeMap<String, String> = parsed.query_pairs().into_owned().collect();
    assert_eq!(query["model"], DEFAULT_REALTIME_MODEL);
    assert_eq!(query["key"], "sk_test");

    for api_key in ["pk_app", "sess_token", "ag_token"] {
        let error = realtime_url(&RealtimeOptions {
            api_key: Some(api_key.to_string()),
            base_url: Some("http://localhost:8788".to_string()),
            ..Default::default()
        })
        .unwrap_err();
        assert_eq!(error.code, "API_KEY");
    }
    let error = realtime_url(&RealtimeOptions {
        base_url: Some("http://localhost:8788".to_string()),
        ..Default::default()
    })
    .unwrap_err();
    assert_eq!(error.code, "API_KEY");

    let samples = [-2.0, -1.0, 0.0, 1.0, 2.0, f32::NAN];
    let decoded = base64_to_pcm16(&pcm16_to_base64(&samples)).unwrap();
    assert_eq!(decoded.len(), samples.len());
    assert_eq!(decoded[0], -1.0);
    assert_eq!(decoded[1], -1.0);
    assert_eq!(decoded[2], 0.0);
    assert_eq!(decoded[3], 32_767.0 / 32_768.0);
    assert_eq!(decoded[4], 32_767.0 / 32_768.0);
    assert_eq!(decoded[5], 0.0);
    assert!(base64_to_pcm16("not base64").is_err());
}

#[tokio::test]
async fn realtime_local_close_is_terminal() {
    let (base_url, server) = realtime_close_server().await;
    let session = connect_realtime(RealtimeOptions {
        api_key: Some("sk_test".to_string()),
        base_url: Some(base_url),
        ..Default::default()
    })
    .await
    .unwrap();
    session.close().await;
    let closed = tokio::time::timeout(Duration::from_secs(2), session.closed())
        .await
        .expect("local close did not complete");
    assert_eq!(closed.code, 1000);
    assert!(!session.is_open());
    let error = session
        .send(RealtimeEvent::new("response.create"))
        .await
        .unwrap_err();
    assert_eq!(error.code, "REALTIME_CLOSED");
    server.await.unwrap();
}

#[test]
fn pcm_helpers_handle_whitespace_and_odd_bytes() {
    let encoded = BASE64.encode([0x00, 0x80, 0xff]);
    let decoded = base64_to_pcm16(&encoded).unwrap();
    assert_eq!(decoded, vec![-1.0]);
    let spaced = format!("{} \n{}", &encoded[..2], &encoded[2..]);
    assert_eq!(base64_to_pcm16(&spaced).unwrap(), decoded);
    assert!(base64_to_pcm16("***").is_err());
    assert_eq!(pcm16_to_base64(&[]), "");
    assert!(base64_to_pcm16("").unwrap().is_empty());
}
