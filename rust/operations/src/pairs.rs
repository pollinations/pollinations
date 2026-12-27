use crate::stats::score_of;
use std::cmp::Ordering;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Model {
    pub name: String,
    pub aliases: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ScoreModel {
    pub rate: f64,
    pub lower: f64,
    pub upper: f64,
    // Keep count arithmetic in f64 to match JavaScript Number semantics.
    pub questions: f64,
    pub correct: f64,
    pub failed: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Comparison {
    pub gap: f64,
    pub significant: bool,
    pub errored: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LeaderboardModel {
    pub identity: Model,
    pub score: ScoreModel,
    pub cost: f64,
    pub status: String,
    pub community: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LeaderboardPair {
    pub community: LeaderboardModel,
    pub official: LeaderboardModel,
    pub gap: f64,
    pub significant: bool,
    pub errored: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Leaderboard {
    pub ranking: Vec<LeaderboardModel>,
    pub pairs: Vec<LeaderboardPair>,
    pub skipped: Vec<LeaderboardModel>,
    pub unscored: Vec<LeaderboardModel>,
}

impl AsRef<Model> for Model {
    fn as_ref(&self) -> &Model {
        self
    }
}

impl AsRef<Model> for LeaderboardModel {
    fn as_ref(&self) -> &Model {
        &self.identity
    }
}

/// Return the model name without publisher, tag, or release suffix.
pub fn base_name(name: &str) -> String {
    let leaf = name.rsplit('/').next().unwrap_or(name);
    let lowercase = leaf.to_lowercase();
    let without_tag = lowercase.split(':').next().unwrap_or("");
    for suffix in ["-free", "-stable", "-preview", "-latest"] {
        if let Some(stripped) = without_tag.strip_suffix(suffix) {
            return stripped.to_string();
        }
    }
    without_tag.to_string()
}

/// Find the official model matching a community model by name, then alias.
pub fn official_twin<'a, T: AsRef<Model>>(model: &T, official_models: &'a [T]) -> Option<&'a T> {
    let base = base_name(&AsRef::<Model>::as_ref(model).name);
    official_models
        .iter()
        .find(|official| base_name(&AsRef::<Model>::as_ref(*official).name) == base)
        .or_else(|| {
            official_models.iter().find(|official| {
                AsRef::<Model>::as_ref(*official)
                    .aliases
                    .iter()
                    .any(|alias| base_name(alias) == base)
            })
        })
}

fn answered(model: &ScoreModel) -> ScoreModel {
    if model.failed > 0.0 {
        let score = score_of(model.correct, model.questions - model.failed);
        ScoreModel {
            rate: score.rate,
            lower: score.lower,
            upper: score.upper,
            ..model.clone()
        }
    } else {
        model.clone()
    }
}

fn side(a: &ScoreModel, b: &ScoreModel) -> i8 {
    if a.lower > b.upper {
        1
    } else if b.lower > a.upper {
        -1
    } else {
        0
    }
}

/// Compare a community model with its official twin using published and answered scores.
pub fn compare_to_twin(community: &ScoreModel, official: &ScoreModel) -> Comparison {
    let gap = community.rate - official.rate;
    let errored = community.failed * 2.0 > community.questions;
    let published = side(community, official);
    let significant =
        !errored && published != 0 && published == side(&answered(community), &answered(official));
    Comparison {
        gap,
        significant,
        errored,
    }
}

fn difference_order(difference: f64) -> Ordering {
    if difference == 0.0 || difference.is_nan() {
        Ordering::Equal
    } else if difference < 0.0 {
        Ordering::Less
    } else {
        Ordering::Greater
    }
}

pub(crate) fn compare_scored(a: &LeaderboardModel, b: &LeaderboardModel) -> Ordering {
    let rate_order = difference_order(b.score.rate - a.score.rate);
    if rate_order == Ordering::Equal {
        difference_order(a.cost - b.cost)
    } else {
        rate_order
    }
}

/// Rank scored models and pair community models with their official twins.
pub fn build_leaderboard(models: &[LeaderboardModel]) -> Leaderboard {
    let mut scored: Vec<LeaderboardModel> = models
        .iter()
        .filter(|model| model.status == "scored")
        .cloned()
        .collect();
    scored.sort_by(compare_scored);

    let official: Vec<LeaderboardModel> = scored
        .iter()
        .filter(|model| !model.community)
        .cloned()
        .collect();
    let mut pairs: Vec<LeaderboardPair> = Vec::new();
    for community in scored.iter().filter(|model| model.community) {
        if let Some(official) = official_twin(community, &official) {
            let comparison = compare_to_twin(&community.score, &official.score);
            pairs.push(LeaderboardPair {
                community: community.clone(),
                official: official.clone(),
                gap: comparison.gap,
                significant: comparison.significant,
                errored: comparison.errored,
            });
        }
    }
    pairs.sort_by(|a, b| difference_order(b.gap.abs() - a.gap.abs()));

    Leaderboard {
        ranking: scored,
        pairs,
        skipped: models
            .iter()
            .filter(|model| model.status == "skipped")
            .cloned()
            .collect(),
        unscored: models
            .iter()
            .filter(|model| model.status == "unscored")
            .cloned()
            .collect(),
    }
}

/// Return significant negative community-to-official gaps in leaderboard order.
pub fn score_gaps(models: &[LeaderboardModel]) -> Vec<LeaderboardPair> {
    build_leaderboard(models)
        .pairs
        .into_iter()
        .filter(|pair| pair.significant && pair.gap < 0.0)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn model(name: &str, aliases: &[&str]) -> Model {
        Model {
            name: name.to_string(),
            aliases: aliases.iter().map(|alias| (*alias).to_string()).collect(),
        }
    }

    fn score_model(rate: f64, margin: f64) -> ScoreModel {
        score_model_with_counts(rate, margin, 0.0, 0.0, 0.0)
    }

    fn score_model_with_counts(
        rate: f64,
        margin: f64,
        questions: f64,
        correct: f64,
        failed: f64,
    ) -> ScoreModel {
        ScoreModel {
            rate,
            lower: (rate - margin).max(0.0),
            upper: (rate + margin).min(1.0),
            questions,
            correct,
            failed,
        }
    }

    fn leaderboard_model(
        name: &str,
        rate: f64,
        margin: f64,
        cost: f64,
        status: &str,
        community: bool,
    ) -> LeaderboardModel {
        leaderboard_model_with_score(name, score_model(rate, margin), cost, status, community)
    }

    fn leaderboard_model_with_score(
        name: &str,
        score: ScoreModel,
        cost: f64,
        status: &str,
        community: bool,
    ) -> LeaderboardModel {
        LeaderboardModel {
            identity: model(name, &[]),
            score,
            cost,
            status: status.to_string(),
            community,
        }
    }

    fn names(models: &[LeaderboardModel]) -> Vec<&str> {
        models
            .iter()
            .map(|model| model.identity.name.as_str())
            .collect()
    }

    #[test]
    fn base_name_drops_publisher_tag_and_release_suffix() {
        let cases = [
            ("community/vendouple/gpt-6-luna:stable", "gpt-6-luna"),
            ("openai/gpt-6-luna", "gpt-6-luna"),
            ("community/x/gemini-3.1-pro-free", "gemini-3.1-pro"),
            ("google/gemini-3.1-pro-preview", "gemini-3.1-pro"),
            ("community/M/glm-5.3:paid", "glm-5.3"),
            ("community/x/gemini-3.1-pro-stable", "gemini-3.1-pro"),
            ("community/x/gemini-3.1-pro-latest", "gemini-3.1-pro"),
        ];
        for (input, expected) in cases {
            assert_eq!(base_name(input), expected, "input: {input}");
        }
    }

    #[test]
    fn official_twin_matches_name_then_alias_and_ignores_unrelated_models() {
        let official = [
            model("openai/gpt-6-luna", &[]),
            model("moonshotai/kimi-k3", &["kimi"]),
        ];
        let by_name = model("community/a/gpt-6-luna:stable", &[]);
        assert_eq!(
            official_twin(&by_name, &official).map(|model| model.name.as_str()),
            Some("openai/gpt-6-luna")
        );

        let by_alias = model("community/a/kimi", &[]);
        assert_eq!(
            official_twin(&by_alias, &official).map(|model| model.name.as_str()),
            Some("moonshotai/kimi-k3")
        );

        let unrelated = model("community/a/pen", &[]);
        assert!(official_twin(&unrelated, &official).is_none());
    }

    #[test]
    fn compare_to_twin_requires_non_overlapping_intervals() {
        let official = score_model(0.9, 0.1);
        let far = compare_to_twin(&score_model(0.3, 0.15), &official);
        assert!(far.significant);
        assert!((far.gap + 0.6).abs() < 1e-9);

        let near = compare_to_twin(&score_model(0.8, 0.15), &official);
        assert!(!near.significant);

        let tiny = compare_to_twin(&score_model(1.0, 0.562), &score_model(0.0, 0.562));
        assert!(!tiny.significant);
    }

    #[test]
    fn compare_to_twin_rejects_mostly_errored_community_endpoint() {
        let official = score_model(0.9, 0.1);
        let broken = compare_to_twin(
            &score_model_with_counts(0.1, 0.1, 30.0, 3.0, 16.0),
            &official,
        );
        assert!(broken.errored);
        assert!(!broken.significant);

        let answering = compare_to_twin(
            &score_model_with_counts(0.1, 0.1, 30.0, 3.0, 15.0),
            &official,
        );
        assert!(!answering.errored);
        assert!(answering.significant);
    }

    #[test]
    fn compare_to_twin_compares_only_answered_questions() {
        let official = score_model_with_counts(1.0, 0.06, 30.0, 30.0, 0.0);
        let flaky = compare_to_twin(
            &score_model_with_counts(0.6, 0.17, 30.0, 18.0, 12.0),
            &official,
        );
        assert!(!flaky.errored);
        assert!(!flaky.significant);

        let weak = compare_to_twin(
            &score_model_with_counts(0.13, 0.1, 30.0, 4.0, 2.0),
            &score_model_with_counts(0.57, 0.17, 30.0, 17.0, 0.0),
        );
        assert!(weak.significant);

        let mixed = compare_to_twin(
            &score_model_with_counts(0.6, 0.17, 30.0, 18.0, 12.0),
            &score_model_with_counts(0.67, 0.14, 30.0, 20.0, 0.0),
        );
        assert!(!mixed.significant);

        let hard_family = compare_to_twin(
            &score_model_with_counts(0.67, 0.14, 30.0, 20.0, 0.0),
            &score_model_with_counts(0.6, 0.17, 30.0, 18.0, 12.0),
        );
        assert!(!hard_family.significant);
    }

    #[test]
    fn build_leaderboard_ranks_pairs_and_separates_statuses() {
        let models = vec![
            leaderboard_model("openai/gpt-6-luna", 0.93, 0.14, 0.01, "scored", false),
            leaderboard_model(
                "community/v/gpt-6-luna:stable",
                0.27,
                0.21,
                0.01,
                "scored",
                true,
            ),
            leaderboard_model("google/gemma", 0.93, 0.14, 0.001, "scored", false),
            leaderboard_model("community/v/original", 0.5, 0.2, 0.01, "scored", true),
            leaderboard_model("vendor/pricey", 0.0, 0.0, 0.01, "skipped", false),
            leaderboard_model("vendor/limited", 0.0, 0.0, 0.0, "unscored", false),
        ];
        let result = build_leaderboard(&models);
        assert_eq!(
            names(&result.ranking),
            vec![
                "google/gemma",
                "openai/gpt-6-luna",
                "community/v/original",
                "community/v/gpt-6-luna:stable",
            ]
        );
        assert_eq!(result.pairs.len(), 1);
        assert_eq!(
            result.pairs[0].official.identity.name.as_str(),
            "openai/gpt-6-luna"
        );
        assert!(result.pairs[0].significant);
        assert_eq!(names(&result.skipped), vec!["vendor/pricey"]);
        assert_eq!(names(&result.unscored), vec!["vendor/limited"]);
    }

    #[test]
    fn build_leaderboard_sorts_pairs_by_absolute_gap() {
        let models = vec![
            leaderboard_model("openai/a", 0.9, 0.05, 0.01, "scored", false),
            leaderboard_model("openai/b", 0.8, 0.05, 0.01, "scored", false),
            leaderboard_model("community/x/a", 0.2, 0.05, 0.01, "scored", true),
            leaderboard_model("community/x/b", 0.6, 0.05, 0.01, "scored", true),
        ];
        let result = build_leaderboard(&models);
        let pair_names: Vec<&str> = result
            .pairs
            .iter()
            .map(|pair| pair.community.identity.name.as_str())
            .collect();
        assert_eq!(pair_names, vec!["community/x/a", "community/x/b"]);
        assert!(result.pairs.iter().all(|pair| pair.significant));
    }

    #[test]
    fn score_gaps_keeps_only_significant_negative_twins() {
        let models = vec![
            leaderboard_model("openai/x", 0.9, 0.1, 0.01, "scored", false),
            leaderboard_model("openai/y", 0.2, 0.1, 0.01, "scored", false),
            leaderboard_model("community/a/x", 0.2, 0.1, 0.01, "scored", true),
            leaderboard_model("community/b/y", 0.9, 0.1, 0.01, "scored", true),
            leaderboard_model_with_score(
                "community/c/x:free",
                score_model_with_counts(0.2, 0.1, 30.0, 0.0, 20.0),
                0.01,
                "scored",
                true,
            ),
        ];
        let gaps = score_gaps(&models);
        assert_eq!(gaps.len(), 1);
        assert_eq!(gaps[0].community.identity.name.as_str(), "community/a/x");
        assert_eq!(gaps[0].official.identity.name.as_str(), "openai/x");
    }

    #[test]
    fn score_gaps_excludes_answered_score_reversals() {
        let models = vec![
            leaderboard_model_with_score(
                "z-ai/x",
                score_model_with_counts(0.6, 0.17, 30.0, 18.0, 12.0),
                0.01,
                "scored",
                false,
            ),
            leaderboard_model_with_score(
                "community/a/x",
                score_model_with_counts(0.67, 0.14, 30.0, 20.0, 0.0),
                0.01,
                "scored",
                true,
            ),
        ];
        assert!(score_gaps(&models).is_empty());
    }

    #[test]
    fn score_gaps_preserves_leaderboard_pair_order() {
        let models = vec![
            leaderboard_model("openai/a", 0.9, 0.05, 0.01, "scored", false),
            leaderboard_model("openai/b", 0.8, 0.05, 0.01, "scored", false),
            leaderboard_model("community/x/a", 0.2, 0.05, 0.01, "scored", true),
            leaderboard_model("community/x/b", 0.6, 0.05, 0.01, "scored", true),
        ];
        let gaps = score_gaps(&models);
        let pair_names: Vec<&str> = gaps
            .iter()
            .map(|pair| pair.community.identity.name.as_str())
            .collect();
        assert_eq!(pair_names, vec!["community/x/a", "community/x/b"]);
    }
}
