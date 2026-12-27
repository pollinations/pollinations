use axum::{
    extract::{Request, State},
    http::StatusCode,
    response::Response,
};
use serde_json::json;

use crate::{
    adapters::{adapter_error, request_from_axum, AdapterResponse},
    auth::{require_api_key, strip_key_query},
    text, AppState,
};

const DEFAULT_MODEL: &str = "openai/gpt-realtime-2.1";

pub async fn dispatch(State(state): State<AppState>, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let mut request = match request_from_axum(request, 1024 * 1024).await {
        Ok(request) => request,
        Err(response) => return response.into_response(),
    };
    let api_key = match require_api_key(&request) {
        Ok(key) => key,
        Err(response) => return response.into_response(),
    };
    if let Err(response) = prepare_model(&state, &path, &mut request) {
        return response.into_response();
    }
    request.path = strip_key_query(&request.path);
    request.set_header("authorization", format!("Bearer {api_key}"));

    if request
        .header("upgrade")
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
    {
        let Some(adapter) = state.realtime_adapter.clone() else {
            return AdapterResponse::json(
                StatusCode::SERVICE_UNAVAILABLE.as_u16(),
                json!({"error": {"message": "Realtime WebSocket provider adapter required"}}),
            )
            .into_response();
        };
        return match adapter.upgrade(request).await {
            Ok(response) => response.into_response(),
            Err(error) => adapter_error(error).into_response(),
        };
    }

    match state.gen_adapter.send(request).await {
        Ok(response) => response.into_response(),
        Err(error) => adapter_error(error).into_response(),
    }
}

fn prepare_model(
    state: &AppState,
    path: &str,
    request: &mut crate::adapters::AdapterRequest,
) -> Result<(), crate::adapters::AdapterResponse> {
    let Some((base, query)) = request.path.split_once('?') else {
        let base = request.path.clone();
        request.path = format!("{base}?model={DEFAULT_MODEL}");
        return Ok(());
    };
    let pairs = url::form_urlencoded::parse(query.as_bytes())
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect::<Vec<_>>();
    let model = pairs
        .iter()
        .find(|(key, _)| key == "model")
        .map(|(_, value)| value.clone());
    let Some(model) = model else {
        let mut serializer = url::form_urlencoded::Serializer::new(String::new());
        for (key, value) in pairs {
            serializer.append_pair(&key, &value);
        }
        serializer.append_pair("model", DEFAULT_MODEL);
        request.path = format!("{base}?{}", serializer.finish());
        return Ok(());
    };
    let endpoint = if path == "/realtime" {
        "/realtime"
    } else {
        "/v1/realtime"
    };
    let models = text::resolve_models(state, &model, endpoint).map_err(|message| {
        crate::adapters::AdapterResponse::json(
            StatusCode::BAD_REQUEST.as_u16(),
            json!({"error": {"message": message}}),
        )
    })?;
    let replacement = models.join(",");
    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    let mut replaced = false;
    for (key, value) in pairs {
        if key == "model" {
            if !replaced {
                serializer.append_pair(&key, &replacement);
                replaced = true;
            }
        } else {
            serializer.append_pair(&key, &value);
        }
    }
    request.path = format!("{base}?{}", serializer.finish());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::DEFAULT_MODEL;

    #[test]
    fn default_realtime_model_is_stable() {
        assert_eq!(DEFAULT_MODEL, "openai/gpt-realtime-2.1");
    }
}
