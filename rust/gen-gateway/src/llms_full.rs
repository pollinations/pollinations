use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use axum::{
    body::Body,
    extract::RawQuery,
    http::{header, HeaderValue, StatusCode},
    response::Response,
};
use pollinations_registry::{bundled_registry, ModelDefinition, ModelOutputModality, Registry};

const COMMUNITY_MODELS_MD: &str = include_str!("../assets/llms-full/root/BRING_YOUR_OWN_MODEL.md");
const POLLINATIONS_PAY_MD: &str = include_str!("../assets/llms-full/root/BRING_YOUR_OWN_POLLEN.md");
const AGENTS_MD: &str = include_str!("../assets/llms-full/root/BUILD_YOUR_OWN_AGENT.md");
const CODING_HARNESSES_MD: &str = include_str!("../assets/llms-full/root/CODING_HARNESSES.md");
const CLI_README: &str = include_str!("../assets/llms-full/cli/README.md");
const CLI_SKILL: &str = include_str!("../assets/llms-full/cli/SKILL.md");
const CLI_TASKS: &str = include_str!("../assets/llms-full/cli/TASKS.md");
const MODEL3D_GENERATION_MD: &str = include_str!("../assets/llms-full/docs/3d-generation.md");
const ACCOUNT_MD: &str = include_str!("../assets/llms-full/docs/account.md");
const ASYNC_JOBS_MD: &str = include_str!("../assets/llms-full/docs/async-jobs.md");
const AUDIO_GENERATION_MD: &str = include_str!("../assets/llms-full/docs/audio-generation.md");
const AUTHENTICATION_MD: &str = include_str!("../assets/llms-full/docs/authentication.md");
const EMBEDDINGS_MD: &str = include_str!("../assets/llms-full/docs/embeddings.md");
const ERRORS_MD: &str = include_str!("../assets/llms-full/docs/errors.md");
const IMAGE_GENERATION_MD: &str = include_str!("../assets/llms-full/docs/image-generation.md");
const INTRODUCTION_MD: &str = include_str!("../assets/llms-full/docs/introduction.md");
const MCP_MD: &str = include_str!("../assets/llms-full/docs/mcp.md");
const MEDIA_STORAGE_MD: &str = include_str!("../assets/llms-full/docs/media-storage.md");
const MODELS_MD: &str = include_str!("../assets/llms-full/docs/models.md");
const PUBLIC_STATS_MD: &str = include_str!("../assets/llms-full/docs/public-stats.md");
const QUICK_START_MD: &str = include_str!("../assets/llms-full/docs/quick-start.md");
const SAFETY_MD: &str = include_str!("../assets/llms-full/docs/safety.md");
const SANDBOXES_MD: &str = include_str!("../assets/llms-full/docs/sandboxes.md");
const SANDBOXES_API_MD: &str = include_str!("../assets/llms-full/docs/sandboxes-api.md");
const SITES_MD: &str = include_str!("../assets/llms-full/docs/sites.md");
const TEXT_GENERATION_MD: &str = include_str!("../assets/llms-full/docs/text-generation.md");
const VIDEO_GENERATION_MD: &str = include_str!("../assets/llms-full/docs/video-generation.md");
const X402_PREPAID_KEYS_MD: &str = include_str!("../assets/llms-full/docs/x402-prepaid-keys.md");
const REALTIME_DOCS: &str = include_str!("../assets/llms-full/realtime.md");

const DEFAULT_REALTIME_MODEL: &str = "openai/gpt-realtime-2.1";
const REALTIME_MODEL_NAMES: &[&str] = &[
    "google/gemini-3.8-live",
    "google/gemini-3.5-transcribe-live",
    "openai/gpt-realtime-2.1",
    "openai/gpt-realtime-2.1-mini",
    "elevenlabs/scribe-v3-live",
    "elevenlabs/scribe-v2-realtime",
    "openai/gpt-live-transcribe",
];
const ELEVENLABS_VOICES: &[&str] = &[
    "alloy",
    "echo",
    "fable",
    "onyx",
    "nova",
    "shimmer",
    "ash",
    "ballad",
    "coral",
    "sage",
    "verse",
    "rachel",
    "domi",
    "bella",
    "elli",
    "charlotte",
    "dorothy",
    "sarah",
    "emily",
    "lily",
    "matilda",
    "adam",
    "antoni",
    "arnold",
    "josh",
    "sam",
    "daniel",
    "charlie",
    "james",
    "fin",
    "callum",
    "liam",
    "george",
    "brian",
    "bill",
];

fn in_group(definition: &ModelDefinition, group: &str) -> bool {
    definition.groups.iter().any(|candidate| candidate == group)
}

fn has_video(definition: &ModelDefinition) -> bool {
    definition
        .output_modalities
        .as_ref()
        .is_some_and(|modalities| modalities.contains(&ModelOutputModality::Video))
}

fn model_vars(registry: &Registry) -> HashMap<String, String> {
    let visible_image: HashSet<String> = registry
        .get_visible_group_models("image")
        .into_iter()
        .collect();
    let image_ids: Vec<String> = registry
        .entries()
        .iter()
        .filter(|(_, definition)| in_group(definition, "image") && !has_video(definition))
        .map(|(name, _)| name.clone())
        .collect();
    let video_ids: Vec<String> = registry
        .entries()
        .iter()
        .filter(|(_, definition)| in_group(definition, "image") && has_video(definition))
        .map(|(name, _)| name.clone())
        .collect();
    let text_models = registry
        .get_visible_group_models("text")
        .into_iter()
        .filter(|id| {
            let definition = registry
                .get_registry_model_definition(id)
                .expect("visible registry model");
            definition
                .supported_endpoints
                .as_ref()
                .is_none_or(|endpoints| {
                    endpoints
                        .iter()
                        .any(|endpoint| endpoint == "/v1/chat/completions")
                })
        })
        .collect::<Vec<_>>()
        .join(", ");
    let image_models = image_ids
        .iter()
        .filter(|id| visible_image.contains(*id))
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    let video_models = video_ids
        .iter()
        .filter(|id| visible_image.contains(*id))
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    let embedding_models = registry
        .entries()
        .iter()
        .filter(|(_, definition)| in_group(definition, "embedding"))
        .map(|(name, _)| name.clone())
        .collect::<Vec<_>>()
        .join(", ");
    HashMap::from([
        ("TEXT_MODELS".to_owned(), text_models),
        ("IMAGE_MODELS".to_owned(), image_models),
        ("VIDEO_MODELS".to_owned(), video_models),
        (
            "REALTIME_MODELS".to_owned(),
            REALTIME_MODEL_NAMES.join(", "),
        ),
        (
            "3D_MODELS".to_owned(),
            registry.get_visible_group_models("model3d").join(", "),
        ),
        (
            "AUDIO_MODELS".to_owned(),
            registry.get_visible_group_models("audio").join(", "),
        ),
        ("EMBEDDING_MODELS".to_owned(), embedding_models),
        ("ELEVENLABS_VOICES".to_owned(), ELEVENLABS_VOICES.join(", ")),
    ])
}

fn interpolate(markdown: &str, vars: &HashMap<String, String>) -> String {
    let mut output = String::with_capacity(markdown.len());
    let mut rest = markdown;
    while let Some(start) = rest.find("{{") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let valid_end = after.find("}}").filter(|end| {
            let key = &after[..*end];
            !key.is_empty()
                && key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        });
        if let Some(end) = valid_end {
            let key = &after[..end];
            if let Some(value) = vars.get(key) {
                output.push_str(value);
            } else {
                output.push_str(&rest[start..start + end + 4]);
            }
            rest = &after[end + 2..];
        } else {
            output.push_str("{{");
            rest = after;
        }
    }
    output.push_str(rest);
    output
}

fn strip_leading_heading(markdown: &str) -> String {
    let bytes = markdown.as_bytes();
    let mut hashes = 0;
    while hashes < bytes.len() && bytes[hashes] == b'#' {
        hashes += 1;
    }
    if hashes == 0
        || hashes > 2
        || hashes >= bytes.len()
        || !matches!(bytes[hashes], b' ' | b'\t' | b'\r' | b'\n' | 0x0b | 0x0c)
    {
        return markdown.trim().to_owned();
    }
    let mut index = hashes + 1;
    while index < bytes.len() && bytes[index] != b'\n' && bytes[index] != b'\r' {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'\n' {
        return markdown.trim().to_owned();
    }
    while index < bytes.len() && bytes[index] == b'\n' {
        index += 1;
    }
    markdown[index..].trim().to_owned()
}

fn strip_cli_readme_heading(markdown: &str) -> String {
    let bytes = markdown.as_bytes();
    if !markdown.starts_with("# ") {
        return markdown.trim().to_owned();
    }
    let mut index = 2;
    while index < bytes.len() && bytes[index] != b'\n' && bytes[index] != b'\r' {
        index += 1;
    }
    if index >= bytes.len() || bytes[index] != b'\n' {
        return markdown.trim().to_owned();
    }
    while index < bytes.len() && bytes[index] == b'\n' {
        index += 1;
    }
    markdown[index..].trim().to_owned()
}

fn strip_frontmatter(markdown: &str) -> String {
    let content_start = if markdown.starts_with("---\r\n") {
        5
    } else if markdown.starts_with("---\n") {
        4
    } else {
        return markdown.to_owned();
    };
    let rest = &markdown[content_start..];
    let mut search_start = 0;
    while let Some(relative) = rest[search_start..].find("\n---") {
        let line_start = search_start + relative + 1;
        let after_dashes = line_start + 3;
        let mut end = after_dashes;
        if rest[end..].starts_with("\r\n") {
            end += 2;
        } else if rest[end..].starts_with("\n") {
            end += 1;
        } else {
            search_start = line_start + 1;
            continue;
        }
        while end < rest.len() && rest.as_bytes()[end] == b'\n' {
            end += 1;
        }
        return rest[end..].to_owned();
    }
    markdown.to_owned()
}

struct DocsContent {
    llm_doc_text: String,
    sections: HashMap<&'static str, String>,
}

fn render_docs_content() -> DocsContent {
    let registry = bundled_registry();
    let vars = model_vars(&registry);
    let text_generation_docs = interpolate(TEXT_GENERATION_MD.trim(), &vars);
    let image_generation_docs = interpolate(IMAGE_GENERATION_MD.trim(), &vars);
    let video_generation_docs = interpolate(VIDEO_GENERATION_MD.trim(), &vars);
    let audio_generation_docs = interpolate(AUDIO_GENERATION_MD.trim(), &vars);
    let model3d_generation_docs = interpolate(MODEL3D_GENERATION_MD.trim(), &vars);
    let embeddings_docs = interpolate(EMBEDDINGS_MD.trim(), &vars);
    let realtime_docs = REALTIME_DOCS
        .replace("${DEFAULT_REALTIME_MODEL}", DEFAULT_REALTIME_MODEL)
        .replace("${REALTIME_MODELS}", &vars["REALTIME_MODELS"]);
    let gen_api_docs = [
        INTRODUCTION_MD.trim(),
        QUICK_START_MD.trim(),
        AUTHENTICATION_MD.trim(),
        X402_PREPAID_KEYS_MD.trim(),
        text_generation_docs.as_str(),
        image_generation_docs.as_str(),
        video_generation_docs.as_str(),
        realtime_docs.as_str(),
        model3d_generation_docs.as_str(),
        audio_generation_docs.as_str(),
        ASYNC_JOBS_MD.trim(),
        embeddings_docs.as_str(),
        MODELS_MD.trim(),
        MEDIA_STORAGE_MD.trim(),
        ACCOUNT_MD.trim(),
        SAFETY_MD.trim(),
        ERRORS_MD.trim(),
        PUBLIC_STATS_MD.trim(),
    ]
    .join("\n\n");
    let user_wallets_section = format!(
        "## Pollinations Pay\n\n{}",
        strip_leading_heading(POLLINATIONS_PAY_MD.trim())
    );
    let publish_model_section = format!(
        "## Publish a Model\n\n{}",
        strip_leading_heading(COMMUNITY_MODELS_MD.trim())
    );
    let publish_agent_section = format!(
        "## Publish an Agent\n\n{}",
        strip_leading_heading(AGENTS_MD.trim())
    );
    let cli_section = format!("## CLI\n\n{}", strip_cli_readme_heading(CLI_README));
    let coding_harnesses_section = format!(
        "## Coding Harnesses\n\n{}",
        strip_leading_heading(CODING_HARNESSES_MD.trim())
    );
    let mcp_section = format!("## MCP Servers\n\n{}", strip_leading_heading(MCP_MD.trim()));
    let sandboxes_section = format!(
        "## Sandboxes\n\n{}\n\n### Sandboxes API\n\n{}",
        strip_leading_heading(SANDBOXES_MD.trim()),
        SANDBOXES_API_MD.trim()
    );
    let sites_section = format!("## Sites\n\n{}", strip_leading_heading(SITES_MD.trim()));
    let llm_doc_text = [
        gen_api_docs.as_str(),
        user_wallets_section.as_str(),
        publish_model_section.as_str(),
        publish_agent_section.as_str(),
        cli_section.as_str(),
        coding_harnesses_section.as_str(),
        mcp_section.as_str(),
        sandboxes_section.as_str(),
        sites_section.as_str(),
    ]
    .join("\n\n");
    let sections = HashMap::from([
        ("api", gen_api_docs),
        ("pollinations-pay", user_wallets_section.clone()),
        ("byop", user_wallets_section),
        ("publish-a-model", publish_model_section),
        ("publish-an-agent", publish_agent_section),
        ("cli", cli_section),
        ("coding-harnesses", coding_harnesses_section),
        ("mcp", mcp_section),
        ("media-storage", MEDIA_STORAGE_MD.trim().to_owned()),
        ("sandboxes", sandboxes_section),
        ("sites", sites_section),
        ("x402", X402_PREPAID_KEYS_MD.trim().to_owned()),
    ]);
    DocsContent {
        llm_doc_text,
        sections,
    }
}

fn render_llms_full(docs: &DocsContent) -> String {
    let skill_without_frontmatter = strip_frontmatter(CLI_SKILL);
    let cli_skill_section = format!(
        "## Polli CLI Skill\n\n{}",
        strip_leading_heading(&skill_without_frontmatter)
    );
    let cli_tasks_section = format!("## Polli CLI Tasks\n\n{}", strip_leading_heading(CLI_TASKS));
    [
        "# Pollinations",
        "> Full Pollinations docs for agents in one file: the API guide, the polli CLI skill, and the CLI task recipes. Index: /llms.txt",
        docs.llm_doc_text.as_str(),
        cli_skill_section.as_str(),
        cli_tasks_section.as_str(),
    ]
    .join("\n\n")
}

fn docs_content() -> &'static DocsContent {
    static DOCS: OnceLock<DocsContent> = OnceLock::new();
    DOCS.get_or_init(render_docs_content)
}

pub(crate) fn docs_page_markdown(path: &str) -> Option<String> {
    let docs = docs_content();
    if path == "/docs"
        || path == "/docs/"
        || path.starts_with("/docs/tag-group/")
        || path.starts_with("/docs/description/")
    {
        return Some(docs.llm_doc_text.clone());
    }
    let slug = path
        .strip_prefix("/docs/tag/")
        .or_else(|| path.strip_prefix("/docs/tag-group/"))
        .or_else(|| path.strip_prefix("/docs/description/"))?;
    const KNOWN_TAGS: &[&str] = &[
        "quick-start",
        "authentication",
        "x402-prepaid-keys",
        "pollinations-pay",
        "publish-a-model",
        "community-models",
        "publish-an-agent",
        "community-agents",
        "cli",
        "coding-harnesses",
        "mcp-servers",
        "sandboxes",
        "sandboxes-api",
        "sites",
        "errors",
        "safety",
        "text",
        "image",
        "video",
        "jobs",
        "realtime",
        "3d",
        "audio",
        "embeddings",
        "models",
        "quests",
        "media-storage",
        "account",
        "public-stats",
    ];
    if !KNOWN_TAGS.contains(&slug) {
        return None;
    }
    // Docs pages share the same plain-text agent guide during content
    // negotiation; the HTML page selects its section separately.
    Some(docs.llm_doc_text.clone())
}

fn llms_full_text() -> &'static str {
    static FULL_TEXT: OnceLock<String> = OnceLock::new();
    FULL_TEXT.get_or_init(|| render_llms_full(docs_content()))
}

pub async fn llms_full() -> Response {
    let mut response = Response::new(Body::from(llms_full_text()));
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=UTF-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=3600"),
    );
    response
}

pub async fn docs_llm(RawQuery(query): RawQuery) -> Response {
    let section = query.as_deref().and_then(|query| {
        url::form_urlencoded::parse(query.as_bytes())
            .find_map(|(key, value)| (key.as_ref() == "section").then(|| value.into_owned()))
    });
    let docs = docs_content();
    let (body, status): (&'static str, StatusCode) = match section.as_deref() {
        None | Some("") => (docs.llm_doc_text.as_str(), StatusCode::OK),
        Some(section) => match docs.sections.get(section) {
            Some(content) => (content.as_str(), StatusCode::OK),
            None => ("Section not found", StatusCode::NOT_FOUND),
        },
    };
    let mut response = Response::new(Body::from(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/plain; charset=UTF-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=3600"),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn heading_and_frontmatter_handling_preserves_contract() {
        assert_eq!(strip_leading_heading("# Title\n\nBody"), "Body");
        assert_eq!(strip_leading_heading("## Title\nBody"), "Body");
        assert_eq!(strip_leading_heading("### Title\nBody"), "### Title\nBody");
        assert_eq!(strip_leading_heading("  # Title\nBody"), "# Title\nBody");
        assert_eq!(strip_cli_readme_heading("## Title\nBody"), "## Title\nBody");
        let skill = strip_frontmatter(CLI_SKILL);
        assert!(!skill.starts_with("---"));
        assert!(!skill.contains("allowed-tools:"));
    }

    #[test]
    fn interpolation_preserves_unknown_placeholders() {
        let vars = HashMap::from([("TEXT_MODELS".to_owned(), "one, two".to_owned())]);
        assert_eq!(
            interpolate(
                "{{TEXT_MODELS}} {{UNKNOWN}} {{BAD-KEY}} {{TEXT_MODELS}}",
                &vars
            ),
            "one, two {{UNKNOWN}} {{BAD-KEY}} one, two"
        );
    }

    #[test]
    fn registry_order_and_local_constants_are_stable() {
        let vars = model_vars(&bundled_registry());
        assert_eq!(
            vars["3D_MODELS"].as_str(),
            "sandflow/dust-v1-9b, sandflow/sand3d-instant-v1, sandflow/sand3d-instant-v1:paid, sandflow/sand3d-object-v1, stability-ai/triposr, meshy/meshy-7.5, tripo3d/p2, microsoft/trellis-2, nvidia/asset-harvester, stability-ai/sf3d, hyper3d/rodin-2.5"
        );
        assert_eq!(
            vars["REALTIME_MODELS"].as_str(),
            "google/gemini-3.8-live, google/gemini-3.5-transcribe-live, openai/gpt-realtime-2.1, openai/gpt-realtime-2.1-mini, elevenlabs/scribe-v3-live, elevenlabs/scribe-v2-realtime, openai/gpt-live-transcribe"
        );
        assert_eq!(
            vars["ELEVENLABS_VOICES"].as_str(),
            "alloy, echo, fable, onyx, nova, shimmer, ash, ballad, coral, sage, verse, rachel, domi, bella, elli, charlotte, dorothy, sarah, emily, lily, matilda, adam, antoni, arnold, josh, sam, daniel, charlie, james, fin, callum, liam, george, brian, bill"
        );
    }

    #[test]
    fn cli_skill_and_tasks_suffix_is_ordered_and_clean() {
        let full = render_llms_full(docs_content());
        let skill = strip_leading_heading(&strip_frontmatter(CLI_SKILL));
        let tasks = strip_leading_heading(CLI_TASKS);
        assert!(full.contains(&skill));
        assert!(full.ends_with(&format!("## Polli CLI Tasks\n\n{tasks}")));
        assert!(
            full.find("## Polli CLI Skill").unwrap() < full.find("## Polli CLI Tasks").unwrap()
        );
        assert!(!full.contains("allowed-tools:"));
    }
}
