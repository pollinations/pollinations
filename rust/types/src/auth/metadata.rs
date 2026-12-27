use std::collections::BTreeSet;

use serde_json::Value;
use url::Url;

use crate::JsonObject;

pub const PREPAID_KEY_REFUSAL: &str = "x402 prepaid keys can only generate text, images, audio and video through gen.pollinations.ai. Sign in at https://enter.pollinations.ai and create a key there for media uploads, MCP servers, Realtime and account features.";
const OWNER_APP_KEY_IDS: [&str; 1] = ["jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0"];

/// Public community-model publisher allowlist from shared/auth/github-id-list.ts.
pub const COMMUNITY_MODEL_ALLOWED_GITHUB_IDS: &[u64] = &[
    36_901_823,
    5_099_901,
    101_795_137,
    248_917_639,
    241_978_997,
    189_873_015,
    74_301_576,
    158_852_059,
    84_981_998,
    204_561_696,
    93_234_024,
    201_248_601,
    206_557_620,
    201_380_514,
    88_273_873,
    45_744_798,
    178_960_782,
    219_871_313,
    45_357_531,
    123_343_834,
    244_879_637,
    216_855_486,
    64_634_725,
    182_555_207,
    195_966_113,
    113_566_110,
    188_266_626,
    183_505_255,
    228_371_309,
    184_364_250,
    162_339_795,
    130_518_306,
    198_414_737,
    205_307_392,
    240_205_932,
    314_960_022,
    57_826_942,
    36_392_751,
    228_795_921,
    30_191_185,
    85_689_068,
    147_928_812,
    24_752_658,
    63_298_614,
    84_572_851,
    177_411_725,
    251_958_874,
    313_017_538,
    160_404_236,
    232_026_792,
    286_385_677,
    156_744_205,
    243_879_765,
    77_214_872,
    11_493_034,
    334_253_163,
    128_448_668,
    319_410_519,
    133_474_899,
    117_812_547,
    202_215_077,
    181_748_869,
    293_850_242,
    311_195_727,
    321_230_251,
    222_464_478,
    336_811_879,
    118_121_166,
    228_286_415,
    140_301_069,
    248_852_494,
    50_811_139,
    197_048_004,
    125_762_682,
    197_126_260,
    337_741_234,
    320_197_033,
    3_012_542,
    17_449_478,
    193_636_367,
    99_681_197,
    188_037_210,
    349_012_933,
    8_180_249,
    311_199_657,
    188_256_078,
    89_467_086,
    137_710_252,
    325_026_130,
    48_719_159,
    286_565_108,
    239_371_501,
    259_797_980,
    18_340_669,
    18_294_669,
];

pub fn is_community_model_allowed_github_id(github_id: Option<u64>) -> bool {
    github_id.is_some_and(|github_id| COMMUNITY_MODEL_ALLOWED_GITHUB_IDS.contains(&github_id))
}

pub fn is_prepaid_key(metadata: Option<&JsonObject>) -> bool {
    metadata
        .and_then(|metadata| metadata.get("createdVia"))
        .and_then(Value::as_str)
        == Some("x402")
}

fn string_value(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn url_host(value: &str) -> Option<String> {
    let url = Url::parse(value).ok()?;
    let host = url.host_str()?;
    Some(match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_string(),
    })
}

fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(value)) => value.to_string(),
        Some(Value::Number(value)) => value.to_string(),
        Some(Value::String(value)) => value.clone(),
        Some(Value::Array(values)) => values
            .iter()
            .map(|value| {
                if value.is_null() {
                    String::new()
                } else {
                    js_string(Some(value))
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

/// Resolve the app attribution without reading a key row or any credential.
pub fn sign_in_app(
    metadata: Option<&JsonObject>,
    byop_client_key_id: Option<&str>,
) -> Option<String> {
    let empty = JsonObject::new();
    let metadata = metadata.unwrap_or(&empty);
    let app = string_value(metadata.get("signInApp"))
        .or_else(|| string_value(metadata.get("originAppKeyId")))
        .or_else(|| byop_client_key_id.map(str::to_string))
        .or_else(|| {
            if metadata.get("createdVia").and_then(Value::as_str) == Some("redirect-auth") {
                let origin = js_string(metadata.get("redirectOrigin"));
                Some(url_host(&origin).unwrap_or_else(|| "@device".to_string()))
            } else {
                None
            }
        })?;
    if app.is_empty() || OWNER_APP_KEY_IDS.contains(&app.as_str()) {
        None
    } else {
        Some(app)
    }
}

pub fn parse_metadata(raw: Option<&str>) -> JsonObject {
    let Some(raw) = raw.filter(|raw| !raw.is_empty()) else {
        return JsonObject::new();
    };
    let Ok(Value::Object(metadata)) = serde_json::from_str::<Value>(raw) else {
        return JsonObject::new();
    };
    metadata
}

pub fn get_redirect_uris(metadata: &JsonObject) -> Vec<String> {
    metadata
        .get("redirectUris")
        .and_then(Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

pub fn redirect_uris_of(metadata: Option<&str>) -> Vec<String> {
    get_redirect_uris(&parse_metadata(metadata))
}

pub fn parse_github_id_list(raw: Option<&str>) -> BTreeSet<u64> {
    let mut ids = BTreeSet::new();
    for part in raw.unwrap_or_default().split(',') {
        let part = part.trim();
        if part.is_empty() || !part.chars().all(|character| character.is_ascii_digit()) {
            continue;
        }
        if let Ok(id) = part.parse::<u64>() {
            if id > 0 {
                ids.insert(id);
            }
        }
    }
    ids
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_parsing_is_strict_about_shape_but_lenient_about_json_errors() {
        assert!(parse_metadata(Some("not json")).is_empty());
        assert!(parse_metadata(Some("[]")).is_empty());
        let metadata = parse_metadata(Some(r#"{"redirectUris":["https://a/cb","",1]}"#));
        assert_eq!(get_redirect_uris(&metadata), ["https://a/cb"]);
    }

    #[test]
    fn sign_in_app_preserves_inheritance_and_owner_exclusion() {
        let metadata = parse_metadata(Some(
            r#"{"createdVia":"redirect-auth","redirectOrigin":"https://app.example:8443"}"#,
        ));
        assert_eq!(
            sign_in_app(Some(&metadata), None).as_deref(),
            Some("app.example:8443")
        );
        let owner = parse_metadata(Some(r#"{"signInApp":"jF3QOFUCn0ipcgRqkTU2kiSFMwZtm7v0"}"#));
        assert_eq!(sign_in_app(Some(&owner), None), None);
        assert!(is_prepaid_key(Some(&parse_metadata(Some(
            r#"{"createdVia":"x402"}"#
        )))));
        let redirect = parse_metadata(Some(
            r#"{"createdVia":"redirect-auth","redirectOrigin":42}"#,
        ));
        assert_eq!(
            sign_in_app(Some(&redirect), None).as_deref(),
            Some("@device")
        );
        assert_eq!(sign_in_app(Some(&redirect), Some("")), None);
    }

    #[test]
    fn github_id_parser_drops_non_numeric_and_zero_entries() {
        let ids = parse_github_id_list(Some(" 123, 0, 12x,456 ,,789 "));
        assert_eq!(ids.into_iter().collect::<Vec<_>>(), [123, 456, 789]);
    }
}
