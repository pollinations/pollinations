import { z } from "zod";
import { getJson } from "../fetch.js";

const API_URL = "https://dev.to/api/articles";

export const devtoTools = [
    [
        "devto_articles",
        "List developer articles from DEV.to (Forem API). Filter by tag, author username, feed state, or top articles over the last N days. Keyless public API.",
        z.object({
            tag: z
                .string()
                .trim()
                .min(1)
                .max(40)
                .regex(/^[a-z0-9]+$/i, "Tag must be alphanumeric.")
                .optional()
                .describe("Filter by tag (alphanumeric, max 40 chars)."),
            username: z
                .string()
                .trim()
                .min(1)
                .max(40)
                .regex(
                    /^[a-z0-9_]+$/i,
                    "Username must be alphanumeric or underscores.",
                )
                .optional()
                .describe(
                    "Filter by author username (alphanumeric/underscores, max 40 chars).",
                ),
            state: z
                .enum(["fresh", "rising", "all"])
                .optional()
                .describe("Article feed state: fresh, rising, or all."),
            top_days: z
                .number()
                .int()
                .min(1)
                .max(365)
                .optional()
                .describe("Return top articles from the last N days (1-365)."),
            limit: z
                .number()
                .int()
                .min(1)
                .max(30)
                .default(10)
                .describe("Number of articles to return (1-30, default 10)."),
        }),
        async ({ tag, username, state, top_days, limit }) => {
            const params = new URLSearchParams({ per_page: String(limit) });
            if (tag) params.set("tag", tag.toLowerCase());
            if (username) params.set("username", username);
            if (state) params.set("state", state);
            if (top_days !== undefined) params.set("top", String(top_days));

            const data = await getJson(`${API_URL}?${params}`);
            if (!Array.isArray(data))
                throw new Error("DEV.to did not return an article list.");

            const articles = data.slice(0, limit).map((article) => ({
                id: article.id,
                title: article.title,
                description: article.description ?? "",
                url: article.url,
                author: article.user?.name || article.user?.username || null,
                publishedAt:
                    article.published_at ?? article.published_timestamp ?? null,
                readingTimeMinutes: article.reading_time_minutes ?? null,
                reactions:
                    article.public_reactions_count ??
                    article.positive_reactions_count ??
                    0,
                comments: article.comments_count ?? 0,
                tags: Array.isArray(article.tag_list)
                    ? article.tag_list
                    : typeof article.tags === "string" && article.tags
                      ? article.tags
                            .split(",")
                            .map((t) => t.trim())
                            .filter(Boolean)
                      : [],
            }));

            return { count: articles.length, articles };
        },
    ],
];
