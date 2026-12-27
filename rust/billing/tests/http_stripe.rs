use pollinations_billing::*;
use rust_decimal::Decimal;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};

fn d(value: &str) -> Decimal {
    value.parse().expect("valid test decimal")
}

fn read_request(stream: &TcpStream) -> String {
    let mut reader = BufReader::new(stream.try_clone().expect("clone request stream"));
    let mut request = String::new();
    let mut content_length = 0;
    loop {
        let mut line = String::new();
        reader.read_line(&mut line).expect("read request header");
        if line.trim().is_empty() {
            request.push_str(&line);
            break;
        }
        if line.to_ascii_lowercase().starts_with("content-length:") {
            content_length = line
                .split_once(':')
                .unwrap()
                .1
                .trim()
                .parse()
                .expect("request content length");
        }
        request.push_str(&line);
    }
    if content_length > 0 {
        let mut body = vec![0; content_length];
        reader.read_exact(&mut body).expect("read request body");
        request.push_str(std::str::from_utf8(&body).expect("UTF-8 request body"));
    }
    request
}

fn start_server(responses: Vec<String>) -> (String, Arc<Mutex<Vec<String>>>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback server");
    let address = listener.local_addr().expect("server address");
    let requests = Arc::new(Mutex::new(Vec::new()));
    let server_requests = Arc::clone(&requests);
    let handle = thread::spawn(move || {
        for body in responses {
            let (mut stream, _) = listener.accept().expect("accept loopback request");
            let request = read_request(&stream);
            server_requests.lock().unwrap().push(request);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream
                .write_all(response.as_bytes())
                .expect("write response");
        }
    });
    (format!("http://{address}"), requests, handle)
}

#[test]
fn http_adapter_uses_caller_urls_and_mock_credentials() {
    let (base, requests, server) = start_server(vec![
        r#"{"id":"in_test"}"#.to_owned(),
        r#"{"id":"in_test","attempt_id":"attempt","user_id":"owner","amount_usd":"20","total_cents":2100,"paid":true}"#.to_owned(),
        r#"{"id":"cs_test","event_id":"evt_test","event_type":"checkout.session.completed","user_id":"owner","pollen_credited":"5","paid":true}"#.to_owned(),
    ]);
    let mut stripe = LoopbackHttpStripe::with_endpoints(
        format!("{base}/custom/invoices"),
        format!("{base}/custom/invoices/{{invoice_id}}"),
        format!("{base}/custom/sessions/{{session_id}}"),
        "sk_test_loopback",
    )
    .expect("loopback HTTP adapter");

    let created = stripe
        .create_auto_top_up_invoice(&CreateAutoTopUpInvoice {
            attempt_id: "attempt".to_owned(),
            user_id: "owner".to_owned(),
            amount_usd: d("20"),
            total_cents: 2_100,
        })
        .expect("create invoice over loopback HTTP");
    assert_eq!(created, "in_test");

    let mut db = SqliteBilling::in_memory().expect("open in-memory SQLite");
    let mut owner = UserRecord::new("owner");
    owner.pack_balance = Some(d("1"));
    db.insert_user(owner).expect("insert user");
    db.insert_auto_top_up_attempt(AutoTopUpAttemptRecord {
        id: "attempt".to_owned(),
        user_id: "owner".to_owned(),
        stripe_invoice_id: Some("in_test".to_owned()),
        amount_usd: d("20"),
        status: AutoTopUpAttemptStatus::Pending,
        failure_reason: None,
        created_at: 100,
        updated_at: 100,
        completed_at: None,
    })
    .expect("insert attempt");
    assert_eq!(
        credit_verified_auto_top_up(&mut db, &mut stripe, "in_test", 2_000).unwrap(),
        AutoTopUpCreditOutcome::Credited {
            pollen_credited: d("20")
        }
    );
    assert_eq!(
        credit_verified_checkout_session(&mut db, &mut stripe, "cs_test", 123).unwrap(),
        CheckoutCreditOutcome::Credited {
            pollen_credited: d("5")
        }
    );
    assert_eq!(db.user("owner").unwrap().pack_balance, Some(d("26")));

    server.join().expect("loopback server");
    let requests = requests.lock().unwrap();
    assert_eq!(requests.len(), 3);
    assert!(requests[0].starts_with("POST /custom/invoices HTTP/1.1"));
    assert!(requests[0].contains("Authorization: Bearer sk_test_loopback"));
    assert!(requests[0].contains("\"attempt_id\":\"attempt\""));
    assert!(requests[1].starts_with("GET /custom/invoices/in_test HTTP/1.1"));
    assert!(requests[2].starts_with("GET /custom/sessions/cs_test HTTP/1.1"));
}

#[test]
fn http_adapter_rejects_non_loopback_endpoints_without_connecting() {
    assert!(LoopbackHttpStripe::new("https://api.stripe.com", "sk_test_mock").is_err());
    assert!(LoopbackHttpStripe::new("http://example.com", "sk_test_mock").is_err());
}
