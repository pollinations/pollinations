import { z } from "zod";
import { getJson } from "../fetch.js";

const DAY_MS = 86_400_000;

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

const languageCode = z
    .string()
    .regex(
        /^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/i,
        "Use a Wikipedia language code such as en, de, fr, ja, or zh-yue.",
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
        "Get the most-read Wikipedia articles for a given UTC date and language from the Wikimedia Featured Feed API. Defaults to yesterday UTC (most recent completed day) and English Wikipedia. Returns ranked articles with view counts, descriptions, extracts, and Wikipedia URLs. No credentials required.",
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
            // for today or a future date is empty, which would look like a real
            // "nothing was read" answer.
            if (targetDate >= new Date().toISOString().slice(0, 10))
                throw new Error(
                    "date must be before today UTC; the most-read list for a day is complete the next day.",
                );
            const lang = language.toLowerCase();
            // The feed for day D lists the most-read pages of D-1, so read the
            // next day's feed and report the day the feed itself names.
            const [year, month, day] = new Date(dayMs(targetDate) + DAY_MS)
                .toISOString()
                .slice(0, 10)
                .split("-");
            const endpoint = `https://api.wikimedia.org/feed/v1/wikipedia/${lang}/featured/${year}/${month}/${day}`;
            const data = await getJson(endpoint);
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
