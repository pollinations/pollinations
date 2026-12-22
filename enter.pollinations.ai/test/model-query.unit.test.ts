import { describe, expect, it } from "vitest";
import {
    applyTypedFilters,
    CATALOG_FILTER_KEYS,
    catalogFilterOptions,
    getModelQueryDraftFilter,
    getModelQueryDraftSuggestionValue,
    getModelQueryFilterTokens,
    getModelQuerySuggestions,
    getModelQueryVisibleSearch,
    joinCatalogQuery,
    MODEL_PAGE_QUERY_FILTER_KEYS,
    matchesModelQuery,
    parseModelQuery,
    removeModelQueryFilterToken,
    replaceModelQueryFilterToken,
    setCatalogFilter,
    splitCatalogQuery,
    suggestModelSearch,
} from "../frontend/src/components/models/model-query.ts";
import type { ModelPrice } from "../frontend/src/components/models/types.ts";

function model(overrides: Partial<ModelPrice> = {}): ModelPrice {
    return {
        name: "example/model",
        type: "text",
        capabilities: [],
        prices: [],
        ...overrides,
    };
}

const matches = (candidate: ModelPrice, query: string): boolean =>
    matchesModelQuery(candidate, parseModelQuery(query));

it("finds canonical catalog entries through old search terms and saved id filters", () => {
    const candidate = model({
        name: "google/gemini-2.5-flash-lite:search",
        aliases: ["gemini-search"],
    });
    expect(matches(candidate, "gemini-search")).toBe(true);
    expect(matches(candidate, "id:GEMINI-SEARCH")).toBe(true);
    expect(matches(candidate, "id:google/gemini-2.5-flash-lite:search")).toBe(
        true,
    );
    expect(matches(candidate, "id:gemini-sea")).toBe(false);
    expect(
        matches(candidate, "id:google/gemini-2.5-flash-lite:search:openrouter"),
    ).toBe(false);
    expect(candidate.name).toBe("google/gemini-2.5-flash-lite:search");
    expect(getModelQuerySuggestions("id:google/", [candidate])).toEqual([
        "id:google/gemini-2.5-flash-lite:search ",
    ]);
    expect(
        matches(
            model({ name: "owner/community-model", community: true }),
            "id:owner/community-model",
        ),
    ).toBe(true);
});

describe("parseModelQuery", () => {
    it("separates case-insensitive filters from text terms", () => {
        expect(
            parseModelQuery(
                "Fast ACCESS:paid SOURCE:community publisher:Alice id:Alice/Coder type:text capability:tool-calling",
            ),
        ).toEqual({
            terms: ["fast"],
            filters: [
                { key: "access", value: "paid" },
                { key: "source", value: "community" },
                { key: "publisher", value: "alice" },
                { key: "id", value: "alice/coder" },
                { key: "type", value: "text" },
                { key: "capability", value: "tool-calling" },
            ],
        });
    });

    it("keeps unsupported, incomplete, and invalid filters as text", () => {
        expect(
            parseModelQuery("unknown:value access: access:any source:any"),
        ).toEqual({
            terms: ["unknown:value", "access:", "access:any", "source:any"],
            filters: [],
        });
    });

    it("keeps additional colons in a filter value", () => {
        expect(parseModelQuery("id:owner/model:variant")).toEqual({
            terms: [],
            filters: [{ key: "id", value: "owner/model:variant" }],
        });
    });

    it("parses a 0-100 success cutoff", () => {
        expect(parseModelQuery("success:50")).toEqual({
            terms: [],
            filters: [{ key: "success", value: "50" }],
        });
        expect(parseModelQuery("success:0 success:100")).toEqual({
            terms: [],
            filters: [
                { key: "success", value: "0" },
                { key: "success", value: "100" },
            ],
        });
        expect(parseModelQuery("success:80.5").filters).toEqual([
            { key: "success", value: "80.5" },
        ]);
        expect(parseModelQuery("success:101 success:abc")).toEqual({
            terms: ["success:101", "success:abc"],
            filters: [],
        });
    });
});

describe("empty model searches", () => {
    const models = [
        model({ name: "fox" }),
        model({ name: "fox paint", type: "image", community: true }),
        model({ name: "fox source:any", community: true }),
        model({ name: "bot", agent: true }),
    ];

    it("offers the other source, keeping the category when it has matches", () => {
        // This source has it in another category, and those are one click away.
        expect(
            suggestModelSearch(models, "source:official fox", "video"),
        ).toBeUndefined();
        expect(
            suggestModelSearch(models, "source:official paint", "image"),
        ).toEqual({
            count: 1,
            category: "image",
            source: "community",
            q: "source:community paint",
        });
    });

    it("counts models under the tab that lists them", () => {
        const guard = model({
            name: "guard",
            supportedEndpoints: ["/v1/moderations"],
        });
        const suggest = (category: "text" | "safety") =>
            suggestModelSearch(
                [guard, model({ name: "guard chat" })],
                "source:community guard",
                category,
            );
        expect(suggest("text")).toMatchObject({ count: 1, category: "text" });
        expect(suggest("safety")).toMatchObject({
            count: 1,
            category: "safety",
        });
    });

    it("preserves literal terms and other filters across both changes", () => {
        expect(
            suggestModelSearch(
                models,
                "Source:official source:any fox status:all",
                "video",
            ),
        ).toEqual({
            count: 1,
            category: "all",
            source: "community",
            q: "source:community source:any fox status:all",
        });
        expect(
            suggestModelSearch(models, "access:free fox", "audio"),
        ).toBeUndefined();
        expect(suggestModelSearch(models, "bot", "all")).toBeUndefined();
    });
});

describe("catalog links", () => {
    const normalize = (query: string) =>
        joinCatalogQuery(splitCatalogQuery(query, CATALOG_FILTER_KEYS));

    it.each([
        ["", "source:official"],
        ["source:official status:all", "source:official"],
        ["source:community", "source:community"],
        ["status:reliable flux", "source:official status:reliable flux"],
        ["SOURCE:community status:all", "source:community"],
        // The last value wins, so typing a filter replaces the menu's.
        ["source:official fox source:community", "source:community fox"],
        ["status:down status:all", "source:official"],
        // Features combine.
        [
            "capability:tool_calling capability:reasoning capability:tool-calling",
            "source:official capability:reasoning capability:tool-calling",
        ],
        // Filters without a menu, and unfinished ones, stay in the search box.
        [
            "id:openai/gpt GPT status:",
            "source:official id:openai/gpt GPT status:",
        ],
    ])("reads '%s' as '%s'", (link, expected) => {
        expect(normalize(link)).toBe(expected);
        expect(normalize(expected)).toBe(expected);
    });

    it("adds no source where a page has no source filter", () => {
        expect(
            splitCatalogQuery("source:community bot", ["publisher"]),
        ).toEqual({ filters: [], text: "source:community bot" });
    });

    it("drops the publisher when the source changes", () => {
        const query = splitCatalogQuery(
            "access:paid publisher:openai fox",
            CATALOG_FILTER_KEYS,
        );
        expect(
            joinCatalogQuery(setCatalogFilter(query, "source", ["community"])),
        ).toBe("access:paid source:community fox");
        // Picking the source it already has changes nothing.
        expect(setCatalogFilter(query, "source", ["official"]).filters).toEqual(
            expect.arrayContaining(query.filters),
        );
    });

    it("drops the publisher for a typed source too, unless both are typed", () => {
        const apply = (text: string) =>
            joinCatalogQuery(
                applyTypedFilters(
                    {
                        ...splitCatalogQuery(
                            "publisher:openai",
                            CATALOG_FILTER_KEYS,
                        ),
                        text,
                    },
                    CATALOG_FILTER_KEYS,
                ),
            );
        expect(apply("fox source:community")).toBe("source:community fox");
        expect(apply("source:official")).toBe(
            "publisher:openai source:official",
        );
        expect(apply("source:community publisher:alice")).toBe(
            "source:community publisher:alice",
        );
    });
});

it("filters community models by the catalog's listing verdict and permits show all", () => {
    // A hidden model stays hidden at 83% until it is back above 85%, so the
    // verdict comes from gen, not from the rate.
    for (const [successRate, listed] of [
        [0, false],
        [83, false],
        [83, true],
        [null, true],
    ] as const) {
        const candidate = model({
            community: true,
            health: {
                status: successRate == null ? "unknown" : "degraded",
                requests: successRate == null ? 0 : 50,
                success_rate: successRate,
                listed,
            },
        });
        expect(matches(candidate, "source:community status:reliable")).toBe(
            listed,
        );
        expect(matches(candidate, "status:reliable")).toBe(listed);
        expect(matches(candidate, "status:all")).toBe(true);
    }
    const official = model({
        health: { status: "down", requests: 50, success_rate: 0, listed: true },
    });
    expect(matches(official, "status:reliable")).toBe(false);
    expect(
        matches(
            {
                ...official,
                community: true,
                agent: true,
                health: {
                    status: "down",
                    requests: 0,
                    success_rate: 0,
                    listed: false,
                },
            },
            "status:reliable",
        ),
    ).toBe(false);
    // Official models without recent traffic stay listed by default (#15377).
    expect(matches(model(), "source:official")).toBe(true);
    expect(matches(official, "source:official")).toBe(true);
    expect(
        matches(
            model({
                health: {
                    status: "healthy",
                    requests: 50,
                    success_rate: 99,
                    listed: true,
                },
            }),
            "source:official",
        ),
    ).toBe(true);
    expect(matches(model(), "status:healthy")).toBe(false);
    expect(getModelQuerySuggestions("status:", [])).toEqual([
        "status:all ",
        "status:degraded ",
        "status:down ",
        "status:healthy ",
        "status:low-sample ",
        "status:unknown ",
    ]);
});

describe("model query filter tokens", () => {
    it("finds completed and in-progress filters", () => {
        expect(
            getModelQueryFilterTokens(
                "source:official capability:tool-calling flux",
            ),
        ).toEqual([
            {
                filter: { key: "source", value: "official" },
                index: 0,
                token: "source:official",
            },
            {
                filter: { key: "capability", value: "tool-calling" },
                index: 1,
                token: "capability:tool-calling",
            },
        ]);
        expect(getModelQueryDraftFilter("source:official access:")).toEqual({
            index: 1,
            key: "access",
            value: "",
        });
    });

    it("removes any selected filter by position", () => {
        expect(
            removeModelQueryFilterToken(
                "source:official capability:tool-calling",
                0,
            ),
        ).toBe("capability:tool-calling");
        expect(
            replaceModelQueryFilterToken(
                "source:official capability:tool-calling",
                0,
                "source:community",
            ),
        ).toBe("source:community capability:tool-calling");
    });

    it("projects filter tokens out of the editable search value", () => {
        const query = "source:official flux capability:tool-calling access:pa";
        const filters = getModelQueryFilterTokens(query);
        const draft = getModelQueryDraftFilter(query, true);

        expect(getModelQueryVisibleSearch(query, filters, draft)).toBe(
            "flux pa",
        );
        expect(
            getModelQueryDraftSuggestionValue(
                "source:official flux access:paid ",
            ),
        ).toBe("paid ");
    });

    it("keeps typed words in draft suggestion values", () => {
        expect(
            getModelQueryDraftSuggestionValue(
                "publisher:openai ",
                "gpt o",
                "o",
            ),
        ).toBe("gpt openai ");
        expect(
            getModelQueryDraftSuggestionValue("publisher:openai ", "gpt", ""),
        ).toBe("gpt openai ");
        expect(getModelQueryDraftSuggestionValue("publisher:openai ")).toBe(
            "openai ",
        );
        expect(
            getModelQueryDraftSuggestionValue("status:unknown ", "un", "un"),
        ).toBe("unknown ");
    });

    it("treats filters unsupported by the current tab as plain text", () => {
        const agentKeys = ["publisher", "id", "capability"] as const;
        const query = "source:community access:paid capability:agent";

        expect(parseModelQuery(query, agentKeys)).toEqual({
            terms: ["source:community", "access:paid"],
            filters: [{ key: "capability", value: "agent" }],
        });
        expect(getModelQueryFilterTokens(query, agentKeys)).toHaveLength(1);
        expect(getModelQueryDraftFilter("access:", false, agentKeys)).toBe(
            undefined,
        );
    });
});

describe("matchesModelQuery", () => {
    it.each([
        ["canonical model ID", { name: "alice/quick-coder" }, "quick-coder"],
        ["title", { displayName: "Rapid Illustrator" }, "illustrator"],
        ["description", { description: "Great at restoration" }, "restoration"],
        ["publisher", { publisher: "Acme Labs" }, "acme"],
        ["base model", { baseModel: "openai-fast" }, "openai-fast"],
        ["input modality", { inputModalities: ["audio"] }, "audio"],
        ["output modality", { outputModalities: ["video"] }, "video"],
        ["capability", { capabilities: ["web_search"] }, "web search"],
    ])("searches the %s", (_field, overrides, query) => {
        expect(matches(model(overrides as Partial<ModelPrice>), query)).toBe(
            true,
        );
    });

    it("requires every free-text term to match", () => {
        const candidate = model({
            displayName: "Quick Coder",
            publisher: "Alice AI",
        });

        expect(matches(candidate, "alice quick")).toBe(true);
        expect(matches(candidate, "alice painter")).toBe(false);
    });

    it.each([
        ["access:free", { free: true }, true],
        ["access:free", { paidOnly: true }, false],
        ["access:paid", { paidOnly: true }, true],
        ["access:paid", {}, false],
        ["access:quest", {}, true],
        ["access:quest", { free: true }, false],
        ["access:quest", { paidOnly: true }, false],
    ])("classifies %s access", (query, overrides, expected) => {
        expect(matches(model(overrides), query)).toBe(expected);
    });

    it("matches official publishers and public community owners", () => {
        const community = model({
            name: "PublicOwner/image-model",
            community: true,
            publisher: "internal-user-123",
        });

        expect(matches(community, "publisher:publicowner")).toBe(true);
        expect(matches(community, "publisher:public")).toBe(false);
        expect(
            matches(
                model({ publisher: "Moonshot AI" }),
                "publisher:moonshot-ai",
            ),
        ).toBe(true);
        expect(
            matches(model({ publisher: "NVIDIA" }), "publisher:nvidia"),
        ).toBe(true);
    });

    it("matches community owners behind the community/ model ID prefix", () => {
        const community = model({
            name: "community/PublicOwner/image-model",
            aliases: ["PublicOwner/image-model"],
            community: true,
            publisher: "Community",
        });

        expect(matches(community, "publisher:publicowner")).toBe(true);
        expect(matches(community, "publisher:community")).toBe(false);
        expect(getModelQuerySuggestions("publisher:", [community])).toEqual([
            "publisher:publicowner ",
        ]);
    });

    it("filters official and community model sources", () => {
        expect(matches(model(), "source:official")).toBe(true);
        expect(matches(model(), "source:community")).toBe(false);
        expect(matches(model({ community: true }), "source:community")).toBe(
            true,
        );
        expect(matches(model({ community: true }), "source:official")).toBe(
            false,
        );
    });

    it("applies a success cutoff to community models and agents only", () => {
        const healthy = model({
            community: true,
            health: { status: "healthy", requests: 50, success_rate: 82 },
        });
        expect(matches(healthy, "success:50")).toBe(true);
        expect(matches(healthy, "success:80")).toBe(true);
        expect(matches(healthy, "success:90")).toBe(false);
        expect(
            matches(
                model({
                    community: true,
                    health: {
                        status: "unknown",
                        requests: 0,
                        success_rate: null,
                    },
                }),
                "success:0",
            ),
        ).toBe(false);
        expect(matches(model(), "success:99")).toBe(true);
        const agent = (success_rate: number) =>
            model({
                community: true,
                agent: true,
                health: { status: "down", requests: 1, success_rate },
            });
        expect(matches(agent(0), "success:50")).toBe(false);
        expect(
            matches(
                model({
                    community: true,
                    agent: true,
                    health: { status: "down", requests: 0, success_rate: 0 },
                }),
                "success:0",
            ),
        ).toBe(false);
        expect(matches(agent(60), "success:50")).toBe(true);
    });

    it("matches an exact canonical ID case-insensitively", () => {
        const candidate = model({ name: "Alice/Quick-Coder" });

        expect(matches(candidate, "id:alice/quick-coder")).toBe(true);
        expect(matches(candidate, "id:quick-coder")).toBe(false);
    });

    it("uses the displayed agent category for type filters", () => {
        const agent = model({ agent: true, type: "text" });

        expect(matches(agent, "type:agent")).toBe(true);
        expect(matches(agent, "type:text")).toBe(false);
        expect(matches(model({ type: "image" }), "type:image")).toBe(true);
    });

    it("matches raw and displayed capabilities with hyphen aliases", () => {
        const candidate = model({
            agent: true,
            capabilities: ["tool_calling", "pollinations_models"],
        });

        expect(matches(candidate, "capability:tool-calling")).toBe(true);
        expect(matches(candidate, "capability:pollinations-models")).toBe(true);
        expect(matches(candidate, "capability:agent")).toBe(true);
        expect(matches(candidate, "capability:reasoning")).toBe(false);
    });

    it("combines text and multiple filters with AND semantics", () => {
        const candidate = model({
            name: "alice/quick-coder",
            displayName: "Quick Coder",
            community: true,
            capabilities: ["reasoning"],
        });

        expect(
            matches(
                candidate,
                "quick publisher:alice type:text capability:reasoning access:quest",
            ),
        ).toBe(true);
        expect(
            matches(candidate, "quick publisher:alice capability:web-search"),
        ).toBe(false);
        expect(matches(candidate, "access:quest access:paid")).toBe(false);
    });

    it("matches an empty query", () => {
        expect(matches(model(), "   ")).toBe(true);
    });
});

describe("Models dashboard filter choices", () => {
    const catalog = [
        model({
            name: "fox",
            publisher: "Studio",
            paidOnly: true,
            health: { status: "healthy", requests: 20, success_rate: 100 },
        }),
        model({
            name: "owl",
            publisher: "Lab",
            health: { status: "down", requests: 20, success_rate: 30 },
        }),
        model({ name: "alice/fox", community: true, free: true }),
    ];
    const options = (
        key: Parameters<typeof catalogFilterOptions>[0],
        query: string,
    ) =>
        catalogFilterOptions(key, catalog, parseModelQuery(query)).map(
            ({ label, disabled }) => (disabled ? `(${label})` : label),
        );

    it("lists only the publishers and features the other filters leave", () => {
        expect(options("publisher", "source:official")).toEqual([
            "Lab",
            "Studio",
        ]);
        expect(options("publisher", "source:official access:quest")).toEqual([
            "Lab",
        ]);
        expect(options("publisher", "source:official fox")).toEqual(["Studio"]);
        expect(options("capability", "source:official")).toEqual([]);
        // A choice from a link stays visible even when nothing matches it.
        expect(options("publisher", "publisher:gone")).toContain("Gone");
    });

    it("lists only what the models have, greyed out when other filters exclude it", () => {
        const query = "source:official status:healthy access:paid";
        expect(options("source", query)).toEqual(["Official", "(Community)"]);
        expect(options("status", query)).toEqual(["Healthy", "(Down)"]);
        expect(options("access", "source:official")).toEqual(["Quest", "Paid"]);
        expect(options("status", "status:reliable")).toContain("Reliable");
        // Changing source drops the publisher, so it does not block the choice.
        expect(options("source", "source:official publisher:lab")).toEqual([
            "Official",
            "Community",
        ]);
    });

    it("greys out features that do not go with the chosen ones", () => {
        const models = [
            model({ capabilities: ["reasoning", "tool_calling"] }),
            model({ capabilities: ["web_search"] }),
            model({
                name: "alice/fox",
                community: true,
                capabilities: ["code_execution"],
            }),
        ];
        const features = (query: string, from = models) =>
            catalogFilterOptions(
                "capability",
                from,
                parseModelQuery(query),
            ).map(({ label, disabled }) => (disabled ? `(${label})` : label));
        expect(features("source:official capability:reasoning")).toEqual([
            "Reasoning",
            "Tool calling",
            "(Web search)",
        ]);
        expect(features("source:community")).toEqual(["Code execution"]);
        // Still removable in a category that has no features at all.
        expect(features("capability:reasoning", [model()])).toEqual([
            "Reasoning",
        ]);
        expect(features("", [])).toEqual([]);
    });

    it("matches the card health states including models without measurements", () => {
        const degraded = model({
            health: { status: "degraded", requests: 20, success_rate: 90 },
        });
        expect(matches(degraded, "status:degraded")).toBe(true);
        expect(matches(degraded, "status:healthy")).toBe(false);
        expect(matches(catalog[1], "status:down")).toBe(true);
        expect(matches(model(), "status:unknown")).toBe(true);
        expect(
            matches(
                model({
                    health: {
                        status: "unknown",
                        requests: 0,
                        success_rate: null,
                    },
                }),
                "status:unknown",
            ),
        ).toBe(true);
        const lowSample = model({
            health: { status: "unknown", requests: 4, success_rate: 75 },
        });
        expect(matches(lowSample, "status:low-sample")).toBe(true);
        expect(matches(lowSample, "status:unknown")).toBe(false);
    });
});

describe("getModelQuerySuggestions", () => {
    const models = [
        model({ name: "openai/gpt", type: "text", publisher: "OpenAI" }),
        model({
            name: "Alice/quick-coder",
            community: true,
            agent: true,
            capabilities: ["tool_calling"],
        }),
        model({ name: "bob/painter", community: true, type: "image" }),
    ];

    it("suggests filter names and their values", () => {
        expect(getModelQuerySuggestions("", models)).toEqual([
            "access:",
            "capability:",
            "id:",
            "publisher:",
            "source:",
            "status:",
            "success:",
            "type:",
        ]);
        expect(getModelQuerySuggestions("success:", models)).toEqual([
            "success:0 ",
            "success:25 ",
            "success:50 ",
            "success:75 ",
            "success:80 ",
            "success:90 ",
        ]);
        expect(getModelQuerySuggestions("access:", models)).toEqual([
            "access:free ",
            "access:paid ",
            "access:quest ",
        ]);
        expect(getModelQuerySuggestions("publisher:a", models)).toEqual([
            "publisher:alice ",
        ]);
        expect(getModelQuerySuggestions("publisher:o", models)).toEqual([
            "publisher:openai ",
        ]);
        expect(getModelQuerySuggestions("source:", models)).toEqual([
            "source:community ",
            "source:official ",
        ]);
    });

    it("completes only the current token", () => {
        expect(getModelQuerySuggestions("fast capability:t", models)).toEqual([
            "fast capability:tool-calling ",
        ]);
        expect(getModelQuerySuggestions("type:", models)).toEqual([
            "type:agent ",
            "type:image ",
            "type:text ",
        ]);
    });

    it("only suggests filters supported by the current tab", () => {
        const agentKeys = ["publisher", "id", "capability"] as const;

        expect(getModelQuerySuggestions("", models, agentKeys)).toEqual([
            "capability:",
            "id:",
            "publisher:",
        ]);
        expect(getModelQuerySuggestions("access:", models, agentKeys)).toEqual(
            [],
        );
    });

    it("does not offer a type filter on the model catalog", () => {
        expect(
            getModelQuerySuggestions("", models, MODEL_PAGE_QUERY_FILTER_KEYS),
        ).toEqual([
            "access:",
            "capability:",
            "id:",
            "publisher:",
            "source:",
            "status:",
        ]);
        expect(
            parseModelQuery("type:image", MODEL_PAGE_QUERY_FILTER_KEYS),
        ).toEqual({
            terms: ["type:image"],
            filters: [],
        });
    });
});
