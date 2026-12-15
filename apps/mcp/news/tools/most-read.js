import { z } from "zod";
import { getJson } from "../fetch.js";

const DAY_MS = 86_400_000;
const MAX_FEED_LOOKBACK_DAYS = 7;
const dayText = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Epoch ms of 00:00 UTC on a YYYY-MM-DD day, or NaN when that day does not exist (e.g. 2026-02-30). */
function dayMs(day) {
    const ms = Date.parse(`${day}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day)
        ? ms
        : NaN;
}

function yesterdayUtc() {
    return new Date(Date.now() - DAY_MS).toISOString().slice(0, 10);
}

const isoDay = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
    .refine((day) => !Number.isNaN(dayMs(day)), "Not a real calendar date.")
    .describe(
        "UTC calendar day in YYYY-MM-DD format (defaults to yesterday UTC)",
    );

// Wikimedia edition codes are a 2-3 letter language tag with optional
// hyphen-separated variants; `simple` is the one content edition with a word
// code, and `be-x-old` has a one-letter variant.
const languageCode = z
    .string()
    .regex(
        /^(?:[a-z]{2,3}(?:-[a-z0-9]{1,12})*|simple)$/i,
        "Use a Wikipedia language code such as en, de, fr, ja, simple, or zh-min-nan.",
    )
    .default("en")
    .describe("Wikipedia language code (default: en, e.g. en, de, fr, es, ja)");

function isBoilerplateArticle(article) {
    const title = article?.title;
    return title === "Main_Page" || title?.startsWith("Special:");
}

export const mostReadTools = [
    [
        "wikipedia_most_read",
        "Get the most-read Wikipedia articles for a given UTC date and language from the Wikimedia Featured Feed API. Defaults to yesterday UTC (most recent completed day) and English Wikipedia; if the latest feed is not published yet, returns the latest published day. Returns ranked articles with view counts, descriptions, extracts, and Wikipedia URLs. No credentials required.",
        z.object({
            date: isoDay.optional(),
            language: languageCode,
            limit: z
                .number()
                .int()
                .min(1)
                .max(50)
                .default(10)
                .describe(
                    "Maximum number of articles to return (default: 10, max: 50)",
                ),
        }),
        async ({ date, language, limit }) => {
            const targetDate = date ?? yesterdayUtc();
            // A day's most-read list is completed the following day; the feed
            // for today or a future date is not populated yet.
            if (targetDate >= dayText(Date.now()))
                throw new Error(
                    "date must be before today UTC; the most-read list for a day is complete the next day.",
                );
            const lang = language.toLowerCase();
            // The feed for day D lists the most-read pages of D-1, so read the
            // next day's feed and report the day the feed itself names. The
            // current day's feed can be published without its mostread block;
            // for the default call, walk back to the latest feed that has one.
            let feedDate = dayText(dayMs(targetDate) + DAY_MS);
            let data;
            for (
                let attempt = 0;
                attempt <= MAX_FEED_LOOKBACK_DAYS;
                attempt++
            ) {
                const [year, month, day] = feedDate.split("-");
                try {
                    data = await getJson(
                        `https://api.wikimedia.org/feed/v1/wikipedia/${lang}/featured/${year}/${month}/${day}`,
                    );
                } catch (error) {
                    // For the default call an unpublished day can be a 404;
                    // keep walking back like an empty feed. Explicit dates
                    // and upstream failures still report the error.
                    if (date === undefined && error?.status === 404) {
                        data = undefined;
                        feedDate = dayText(dayMs(feedDate) - DAY_MS);
                        continue;
                    }
                    throw error;
                }
                if (
                    Array.isArray(data?.mostread?.articles) ||
                    date !== undefined
                )
                    break;
                feedDate = dayText(dayMs(feedDate) - DAY_MS);
            }
            const raw = Array.isArray(data?.mostread?.articles)
                ? data.mostread.articles
                : [];
            const filtered = raw.filter(
                (article) => !isBoilerplateArticle(article),
            );
            const articles = filtered.slice(0, limit).map((article, index) => ({
                rank: index + 1,
                title: article.normalizedtitle ?? article.title,
                views: article.views ?? null,
                description: article.description ?? null,
                extract: article.extract ?? null,
                url: article.content_urls?.desktop?.page ?? null,
            }));

            return {
                date: data?.mostread?.date?.replace(/Z$/, "") ?? targetDate,
                language: lang,
                totalAvailable: filtered.length,
                articles,
            };
        },
    ],
];
