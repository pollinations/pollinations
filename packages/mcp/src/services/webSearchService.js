import { z } from "zod";
import { createMCPResponse, createTextContent } from "../utils/coreUtils.js";

const TAVILY_BASE = "https://api.tavily.com";

async function tavilySearch(params, _context) {
    const {
        query,
        max_results = 10,
        search_depth = "advanced",
        topic = "general",
        time_range,
        include_images = false,
        include_image_descriptions = false,
        include_raw_content = false,
        include_domains,
        exclude_domains,
    } = params;

    if (!query || typeof query !== "string") {
        throw new Error("Query string is required");
    }

    const body = {
        query,
        max_results,
        search_depth,
        topic,
        time_range,
        include_images,
        include_image_descriptions,
        include_raw_content,
        include_domains,
        exclude_domains,
    };

    const response = await fetch(`${TAVILY_BASE}/search`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Tavily-Access-Mode": "keyless",
        },
        body: JSON.stringify(body),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => "Unknown error");
        throw new Error(
            `Tavily search failed: ${response.status} ${errorText}`,
        );
    }

    const data = await response.json();
    return createMCPResponse([createTextContent(data, true)]);
}

async function tavilyExtract(params, _context) {
    const { urls, extract_depth = "basic", format = "markdown" } = params;

    if (!urls || !Array.isArray(urls) || urls.length === 0) {
        throw new Error("URLs array is required and must not be empty");
    }

    const body = {
        urls,
        extract_depth,
        format,
    };

    const response = await fetch(`${TAVILY_BASE}/extract`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "X-Tavily-Access-Mode": "keyless",
        },
        body: JSON.stringify(body),
    });

    if (!response.ok) {
        const errorText = await response.text().catch(() => "Unknown error");
        throw new Error(
            `Tavily extract failed: ${response.status} ${errorText}`,
        );
    }

    const data = await response.json();
    return createMCPResponse([createTextContent(data, true)]);
}

const searchSchema = {
    query: z
        .string()
        .describe(
            "Search query. Keep it short and specific, in the words the page itself would use; one idea per query.",
        ),
    max_results: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .default(10)
        .describe("Maximum number of search results to return"),
    search_depth: z
        .enum(["basic", "advanced"])
        .optional()
        .default("advanced")
        .describe(
            "Depth of the search: 'basic' for generic results, 'advanced' for more thorough search",
        ),
    topic: z
        .enum(["general", "news"])
        .optional()
        .default("general")
        .describe("Search category"),
    time_range: z
        .enum(["day", "week", "month", "year"])
        .optional()
        .describe("Time range back from current date to include in results"),
    include_images: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include a list of query-related images"),
    include_image_descriptions: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include image descriptions"),
    include_raw_content: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include cleaned and parsed HTML content of each result"),
    include_domains: z
        .array(z.string())
        .optional()
        .describe("List of domains to specifically include (hard filter)"),
    exclude_domains: z
        .array(z.string())
        .optional()
        .describe("List of domains to specifically exclude"),
};

const extractSchema = {
    urls: z
        .array(z.string().url())
        .describe(
            "List of URLs to extract content from. Prefer URLs from search results",
        ),
    extract_depth: z
        .enum(["basic", "advanced"])
        .optional()
        .default("basic")
        .describe(
            "Use 'advanced' for LinkedIn, protected sites, or tables/embedded content",
        ),
    format: z
        .enum(["markdown", "text"])
        .optional()
        .default("markdown")
        .describe("Output format"),
};

export const webSearchTools = [
    [
        "tavily_search",
        "Search the web for current information using Tavily (keyless, rate-limited). Use for news, facts, or data beyond your knowledge cutoff. Returns snippets and source URLs. For full page content, use tavily_extract.",
        searchSchema,
        tavilySearch,
    ],
    [
        "tavily_extract",
        "Extract clean content from URLs using Tavily (keyless, rate-limited). Returns raw page content in markdown or text. Use to read a page in full or confirm a fact from search results.",
        extractSchema,
        tavilyExtract,
    ],
];
