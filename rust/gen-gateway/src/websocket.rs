use serde_json::json;

use crate::adapters::{
    AdapterError, AdapterFuture, AdapterRequest, AdapterResponse, ProviderAdapter,
};

/// A loopback WebSocket upgrade adapter for native tests. It performs the
/// RFC 6455 handshake without opening a network socket; production frame
/// proxying still requires a real WebSocket provider adapter.
#[derive(Clone, Default)]
pub struct LoopbackWebSocketAdapter;

impl ProviderAdapter for LoopbackWebSocketAdapter {
    fn send(&self, _request: AdapterRequest) -> AdapterFuture {
        Box::pin(async {
            Err(AdapterError::new(
                "Loopback WebSocket adapter only supports upgrades",
            ))
        })
    }

    fn upgrade(&self, request: AdapterRequest) -> AdapterFuture {
        Box::pin(async move {
            let Some(key) = request.header("sec-websocket-key") else {
                return Ok(AdapterResponse::json(
                    400,
                    json!({"error": {"message": "Sec-WebSocket-Key is required"}}),
                ));
            };
            if request.header("sec-websocket-version") != Some("13") {
                return Ok(AdapterResponse::json(
                    400,
                    json!({"error": {"message": "Unsupported WebSocket version"}}),
                ));
            }
            let mut response = AdapterResponse::new(101, Vec::new());
            response.set_header("upgrade", "websocket");
            response.set_header("connection", "Upgrade");
            response.set_header("sec-websocket-accept", websocket_accept(key));
            Ok(response)
        })
    }
}

fn websocket_accept(key: &str) -> String {
    let digest = crate::mcp_discovery::sha1_hex(
        format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes(),
    );
    let bytes = (0..20)
        .map(|index| {
            u8::from_str_radix(&digest[index * 2..index * 2 + 2], 16).expect("SHA-1 hex digest")
        })
        .collect::<Vec<_>>();
    base64(&bytes)
}

fn base64(input: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let value = (chunk[0] as u32) << 16
            | (chunk.get(1).copied().unwrap_or(0) as u32) << 8
            | chunk.get(2).copied().unwrap_or(0) as u32;
        output.push(ALPHABET[((value >> 18) & 63) as usize] as char);
        output.push(ALPHABET[((value >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            output.push(ALPHABET[((value >> 6) & 63) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(ALPHABET[(value & 63) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::websocket_accept;

    #[test]
    fn accept_matches_the_rfc_vector() {
        assert_eq!(
            websocket_accept("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }
}
