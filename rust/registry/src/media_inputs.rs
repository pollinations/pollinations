use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MediaDuration {
    #[serde(rename = "input")]
    Input,
    #[serde(rename = "prompt")]
    Prompt,
    #[serde(rename = "auto-with-video")]
    AutoWithVideo,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PromptWithImage {
    Optional,
    Unused,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaInputs {
    #[serde(default)]
    pub duration: Option<MediaDuration>,
    #[serde(default)]
    pub max_reference_seconds: Option<f64>,
    #[serde(default)]
    pub max_frame_pair_seconds: Option<f64>,
    #[serde(default)]
    pub requires_image: Option<bool>,
    #[serde(default)]
    pub prompt_with_image: Option<PromptWithImage>,
}

const fn inputs(
    duration: Option<MediaDuration>,
    max_reference_seconds: Option<f64>,
    max_frame_pair_seconds: Option<f64>,
    requires_image: Option<bool>,
    prompt_with_image: Option<PromptWithImage>,
) -> MediaInputs {
    MediaInputs {
        duration,
        max_reference_seconds,
        max_frame_pair_seconds,
        requires_image,
        prompt_with_image,
    }
}

pub static MEDIA_INPUTS: &[(&str, MediaInputs)] = &[
    (
        "alibaba/wan-2.7",
        inputs(None, Some(10.0), None, None, None),
    ),
    (
        "google/gemini-omni-1.2-flash",
        inputs(None, None, Some(10.0), None, None),
    ),
    (
        "bytedance/seedance-2.0",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "bytedance/seedance-2.0-mini",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "bytedance/seedance-2.0-fast",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "bytedance/seedance-2.5",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "bytedance/seedance-2.5-flash",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "bytedance/seedance-2.6",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "bytedance/seedance-2.6-flash",
        inputs(Some(MediaDuration::AutoWithVideo), None, None, None, None),
    ),
    (
        "prunaai/p-video-2-pro-replace",
        inputs(Some(MediaDuration::Input), None, None, None, None),
    ),
    (
        "prunaai/p-video-edit",
        inputs(Some(MediaDuration::Input), None, None, None, None),
    ),
    (
        "prunaai/p-video-2-pro-lipsync",
        inputs(Some(MediaDuration::Input), None, None, None, None),
    ),
    (
        "prunaai/p-video-upscale",
        inputs(Some(MediaDuration::Input), None, None, None, None),
    ),
    (
        "google/lyria-3.5",
        inputs(Some(MediaDuration::Prompt), None, None, None, None),
    ),
    (
        "sonilo/sonilo-1.1-sfx",
        inputs(Some(MediaDuration::Input), None, None, None, None),
    ),
    (
        "prunaai/p-image-edit",
        inputs(None, None, None, Some(true), None),
    ),
    (
        "sandflow/dust-v1-9b",
        inputs(None, None, None, None, Some(PromptWithImage::Unused)),
    ),
    (
        "sandflow/sand3d-instant-v1",
        inputs(None, None, None, None, Some(PromptWithImage::Unused)),
    ),
    (
        "sandflow/sand3d-object-v1",
        inputs(None, None, None, None, Some(PromptWithImage::Optional)),
    ),
    (
        "hyper3d/rodin-2.5",
        inputs(None, None, None, None, Some(PromptWithImage::Optional)),
    ),
];

pub fn media_inputs(id: &str) -> Option<&'static MediaInputs> {
    MEDIA_INPUTS
        .iter()
        .find(|(candidate, _)| *candidate == id)
        .map(|(_, inputs)| inputs)
}
