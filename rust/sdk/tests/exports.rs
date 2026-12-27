use pollinations_sdk::{
    authorize_url, base64_to_pcm16, pcm16_to_base64, wrap_audio_response, AudioBinaryResponse,
    AuthorizeOptions, SafetyFeature, TextGenerateOptions, ValidationResult,
};

#[test]
fn root_reexports_validation_result() {
    let result: ValidationResult = TextGenerateOptions::default().validate();
    assert!(result.is_ok());
}

#[test]
fn root_reexports_safety_feature() {
    assert_eq!(SafetyFeature::Privacy.as_str(), "privacy");
}

#[test]
fn root_reexports_oauth_and_realtime_helpers() {
    let url = authorize_url(&AuthorizeOptions {
        redirect_url: "https://app.example/callback".to_string(),
        app_key: Some("pk_test".to_string()),
        ..Default::default()
    });
    assert!(url.starts_with("https://enter.pollinations.ai/authorize?"));
    assert!(url.contains("client_id=pk_test"));

    let encoded = pcm16_to_base64(&[0.0, 0.5, -0.5]);
    let decoded = base64_to_pcm16(&encoded).unwrap();
    assert_eq!(decoded.len(), 3);
    assert!((decoded[1] - 0.5).abs() < 0.0001);
}

#[test]
fn root_reexports_binary_response_wrapper() {
    let response = wrap_audio_response(AudioBinaryResponse {
        buffer: vec![1, 2, 3],
        content_type: "audio/mpeg".to_string(),
    });
    assert_eq!(response.to_base64(), "AQID");
    assert_eq!(response.to_data_url(), "data:audio/mpeg;base64,AQID");
}
