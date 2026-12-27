// Use the registry's public type surface rather than importing the runtime or
// catalog implementation modules.
use super::ModelDefinition;
use crate::domain::ModelOutputModality;
use crate::Field;

fn is_video_service(definition: &ModelDefinition) -> bool {
    match &definition.output_modalities {
        Field::Value(modalities) => modalities.contains(&ModelOutputModality::Video),
        Field::Undefined | Field::Null => false,
    }
}

fn image_model_ids(
    entries: &[(String, ModelDefinition)],
    image_ids: &[String],
    video: bool,
) -> Vec<String> {
    let mut result = Vec::new();
    for id in image_ids {
        let Some((_, definition)) = entries.iter().find(|(entry_id, _)| entry_id == id) else {
            continue;
        };
        if is_video_service(definition) == video {
            result.push(id.clone());
        }
    }
    result
}

/// Return image-service IDs whose output modalities include video, in the
/// insertion order supplied by `image_ids`.
pub fn get_video_model_ids(
    entries: &[(String, ModelDefinition)],
    image_ids: &[String],
) -> Vec<String> {
    image_model_ids(entries, image_ids, true)
}

/// Return image-service IDs whose output modalities do not include video, in
/// the insertion order supplied by `image_ids`.
pub fn get_image_model_ids(
    entries: &[(String, ModelDefinition)],
    image_ids: &[String],
) -> Vec<String> {
    image_model_ids(entries, image_ids, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_string()).collect()
    }

    fn entry(
        id: &str,
        output_modalities: Field<Vec<ModelOutputModality>>,
    ) -> (String, ModelDefinition) {
        (
            id.to_string(),
            ModelDefinition {
                output_modalities,
                ..Default::default()
            },
        )
    }

    #[test]
    fn ids_preserve_group_order_and_partition_video_services() {
        let entries = vec![
            entry(
                "video-b",
                Field::Value(vec![ModelOutputModality::Text, ModelOutputModality::Video]),
            ),
            entry("image-b", Field::Value(vec![ModelOutputModality::Image])),
            entry("video-a", Field::Value(vec![ModelOutputModality::Video])),
            entry("image-a", Field::Value(vec![ModelOutputModality::Text])),
        ];
        let image_ids = strings(&["image-a", "video-a", "image-b", "video-b"]);

        assert_eq!(
            get_video_model_ids(&entries, &image_ids),
            strings(&["video-a", "video-b"])
        );
        assert_eq!(
            get_image_model_ids(&entries, &image_ids),
            strings(&["image-a", "image-b"])
        );
    }

    #[test]
    fn hidden_and_fallback_only_ids_are_not_filtered() {
        let mut hidden = entry(
            "hidden-image",
            Field::Value(vec![ModelOutputModality::Image]),
        );
        hidden.1.hidden = Field::Value(true);
        let mut fallback = entry(
            "fallback-video",
            Field::Value(vec![ModelOutputModality::Video]),
        );
        fallback.1.fallback_only = Field::Value(true);
        let entries = vec![hidden, fallback];
        let image_ids = strings(&["hidden-image", "fallback-video"]);

        assert_eq!(
            get_video_model_ids(&entries, &image_ids),
            strings(&["fallback-video"])
        );
        assert_eq!(
            get_image_model_ids(&entries, &image_ids),
            strings(&["hidden-image"])
        );
    }

    #[test]
    fn undefined_null_and_empty_modalities_are_not_video() {
        let entries = vec![
            entry("omitted", Field::Undefined),
            entry("null", Field::Null),
            entry("empty", Field::Value(Vec::new())),
            entry("video", Field::Value(vec![ModelOutputModality::Video])),
        ];
        let image_ids = strings(&["omitted", "null", "empty", "video"]);

        assert_eq!(
            get_video_model_ids(&entries, &image_ids),
            strings(&["video"])
        );
        assert_eq!(
            get_image_model_ids(&entries, &image_ids),
            strings(&["omitted", "null", "empty"])
        );
    }
}
