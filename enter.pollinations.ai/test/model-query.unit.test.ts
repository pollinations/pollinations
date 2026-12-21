import { describe, expect, it } from "vitest";
import {
    catalogFilterSuggestions,
    catalogScopeOptions,
    clearModelShortcuts,
    commitCatalogScope,
    ensureModelQueryDefaults,
    getModelQueryDraftFilter,
    getModelQueryDraftSuggestionValue,
    getModelQueryFilterTokens,
    getModelQuerySuggestions,
    getModelQueryVisibleSearch,
    MODEL_PAGE_QUERY_FILTER_KEYS,
    matchesModelQuery,
    matchingModelCategories,
    modelFilterOptions,
    modelQueryAfterToggle,
    modelScopeOptions,
    parseModelQuery,
    removeModelQueryFilterToken,
    replaceModelQueryFilterToken,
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

    it("tries the same source first, then keeps the category when switching", () => {
        expect(
            suggestModelSearch(models, "source:official fox", "image"),
        ).toEqual({
            count: 1,
            category: "all",
            q: "source:official fox",
        });
        expect(
            suggestModelSearch(models, "source:official paint", "image"),
        ).toEqual({
            count: 1,
            category: "image",
            source: "community",
            q: "source:community paint",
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

describe("model query defaults", () => {
    it("preselects official models of every status without replacing explicit or unfinished filters", () => {
        expect(ensureModelQueryDefaults("")).toBe("source:official status:all");
        expect(ensureModelQueryDefaults("capability:reasoning")).toBe(
            "source:official status:all capability:reasoning",
        );
        expect(ensureModelQueryDefaults("source:community")).toBe(
            "status:all source:community",
        );
        expect(ensureModelQueryDefaults("status:reliable")).toBe(
            "source:official status:reliable",
        );
        expect(ensureModelQueryDefaults("source: status:")).toBe(
            "source: status:",
        );
        expect(ensureModelQueryDefaults("SOURCE:community status:all")).toBe(
            "SOURCE:community status:all",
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
    expect(matches(model(), ensureModelQueryDefaults(""))).toBe(true);
    expect(matches(official, ensureModelQueryDefaults(""))).toBe(true);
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
            ensureModelQueryDefaults(""),
        ),
    ).toBe(true);
    expect(matches(model(), "status:healthy")).toBe(false);
    expect(getModelQuerySuggestions("status:", [])).toEqual([
        "status:all ",
        "status:degraded ",
        "status:down ",
        "status:healthy ",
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
    const suggest = (query: string, token: string) =>
        getModelQuerySuggestions(
            token,
            catalog,
            MODEL_PAGE_QUERY_FILTER_KEYS,
            parseModelQuery(query),
        );

    it("narrows suggestions in either selection order and respects the search text", () => {
        expect(suggest("source:official publisher:studio", "access:")).toEqual([
            "access:paid ",
        ]);
        expect(suggest("source:official access:quest", "publisher:")).toEqual([
            "publisher:lab ",
        ]);
        expect(suggest("source:official fox", "publisher:")).toEqual([
            "publisher:studio ",
        ]);
        expect(suggest("source:official status:healthy", "id:")).toEqual([
            "id:fox ",
        ]);
    });

    it("checks a replacement against every other filter and keeps unavailable choices visible", () => {
        const query = parseModelQuery(
            "source:official status:healthy access:paid",
        );
        expect(catalogScopeOptions("source", catalog, query)).toEqual([
            { value: "official", disabled: false },
            { value: "community", disabled: true },
        ]);
        expect(suggest("source:official status:healthy", "status:d")).toEqual([
            "status:down ",
        ]);
        expect(
            suggest("source:official status:healthy access:paid", "status:d"),
        ).toEqual([]);
        expect(suggest("source:community", "status:")).toEqual([
            "status:all ",
            "status:unknown ",
        ]);
        expect(suggest("source:community", "status:no")).toEqual([
            "status:unknown ",
        ]);
        expect(suggest("source:official", "status:no")).toEqual([]);
        expect(
            commitCatalogScope(
                "source:official status:all fox source:community status:down",
            ),
        ).toBe("fox source:community status:down");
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
    });
});

describe("clickable model filters", () => {
    it("hides only Down and keeps models with no measurements", () => {
        const catalog = [
            model({
                health: { status: "healthy", requests: 1, success_rate: 100 },
            }),
            model({
                health: { status: "degraded", requests: 10, success_rate: 70 },
            }),
            model(),
            model({
                health: { status: "unknown", requests: 0, success_rate: null },
            }),
            model({ health: { status: "down", requests: 8, success_rate: 0 } }),
        ];
        const all = "source:official status:all";
        const hidden = modelQueryAfterToggle(all, "status", "hide-down");
        expect(catalog.map((candidate) => matches(candidate, hidden))).toEqual([
            true,
            true,
            true,
            true,
            false,
        ]);
        expect(modelQueryAfterToggle(hidden, "status", "hide-down")).toBe(all);
        expect(
            catalogFilterSuggestions(catalog, hidden, {
                key: "status",
                value: "d",
                index: 2,
            }),
        ).toEqual(["status:degraded "]);
        expect(matches(catalog[1], `${hidden} status:healthy`)).toBe(false);
    });

    it("shows publishers from the active source and clears the old publisher on a switch", () => {
        const catalog = [
            model({ name: "fox", publisher: "Studio" }),
            model({ name: "owl", publisher: "Lab" }),
            model({
                name: "community/alice/fox",
                community: true,
                publisher: "Studio",
            }),
        ];
        const original = "fox publisher:studio source:official status:all";
        const publishers = (query: string) =>
            modelFilterOptions(catalog, query)
                .find((group) => group.key === "publisher")
                ?.options.map((option) => option.label);
        expect(publishers(original)).toEqual(["Lab", "Studio"]);
        expect(
            modelScopeOptions(catalog, original)[0].options.find(
                (o) => o.value === "community",
            )?.disabled,
        ).toBe(false);
        expect(modelQueryAfterToggle(original, "source", "official")).toBe(
            original,
        );
        const switched = modelQueryAfterToggle(original, "source", "community");
        expect(switched).toBe("fox source:community status:all");
        expect(publishers(switched)).toEqual(["alice"]);
        expect(
            modelQueryAfterToggle(
                `${switched} publisher:alice`,
                "source",
                "official",
            ),
        ).toBe("fox source:official status:all");
        expect(
            commitCatalogScope(`${original} source:community publisher:alice`),
        ).toBe("fox status:all source:community publisher:alice");
        expect(
            suggestModelSearch(
                catalog,
                "fox source:official publisher:lab",
                "text",
            ),
        ).toEqual({
            count: 1,
            category: "text",
            source: "community",
            q: "fox source:community",
        });
    });

    it("keeps distinct typed statuses until an explicit reset", () => {
        expect(
            commitCatalogScope(
                "status:all status:healthy fox status:down status:down",
            ),
        ).toBe("status:healthy fox status:down");
        expect(
            commitCatalogScope("status:down status:all status:degraded"),
        ).toBe("status:degraded");
        expect(
            commitCatalogScope("status:reliable status:healthy status:all"),
        ).toBe("status:all");
    });

    it("leaves status unselected by default while keeping a source selected", () => {
        const [source, status] = modelScopeOptions(
            [model()],
            ensureModelQueryDefaults(""),
        );
        expect(
            source.options.filter((o) => o.active).map((o) => o.value),
        ).toEqual(["official"]);
        expect(status.options.map((o) => o.value)).toEqual([
            "healthy",
            "degraded",
            "down",
            "unknown",
        ]);
        expect(status.options.some((o) => o.active)).toBe(false);
    });

    it("matches any selected status while respecting source, text and other filters", () => {
        const healthy = model({
            name: "fox",
            health: { status: "healthy", requests: 40, success_rate: 100 },
        });
        const degraded = model({
            name: "fox",
            health: { status: "degraded", requests: 40, success_rate: 90 },
        });
        const down = model({
            name: "fox",
            health: { status: "down", requests: 40, success_rate: 50 },
        });
        const unknown = model({
            name: "fox",
            health: { status: "unknown", requests: 0, success_rate: null },
        });
        const catalog = [healthy, degraded, down, unknown];
        const base = "source:official status:all fox input:text";
        const candidates = catalog.map((m) => ({
            ...m,
            inputModalities: ["text"],
        }));
        const first = modelQueryAfterToggle(base, "status", "healthy");
        const both = modelQueryAfterToggle(first, "status", "unknown");
        expect(
            candidates
                .filter((m) => matches(m, both))
                .map((m) => m.health?.status),
        ).toEqual(["healthy", "unknown"]);
        expect(matches({ ...candidates[0], community: true }, both)).toBe(
            false,
        );
        expect(matches({ ...candidates[0], name: "owl" }, both)).toBe(false);
        expect(matches(healthy, both)).toBe(false);
        expect(matches(model(), "status:unknown")).toBe(true);
        const [, status] = modelScopeOptions(candidates, both);
        expect(
            status.options.filter((o) => o.active).map((o) => o.label),
        ).toEqual(["Healthy", "No data"]);
        expect(status.options.some((o) => o.disabled)).toBe(false);
        const onlyUnknown = modelQueryAfterToggle(both, "status", "healthy");
        expect(matches(candidates[0], onlyUnknown)).toBe(false);
        expect(matches(candidates[3], onlyUnknown)).toBe(true);
        expect(modelQueryAfterToggle(onlyUnknown, "status", "unknown")).toBe(
            base,
        );
        expect(
            catalogFilterSuggestions(candidates, both, {
                key: "status",
                value: "d",
                index: 5,
            }),
        ).toEqual(["status:degraded ", "status:down "]);
    });

    it("checks each status against the other filters, even with one selected", () => {
        const catalog = [
            model({
                health: { status: "degraded", requests: 20, success_rate: 90 },
            }),
            model({
                health: { status: "down", requests: 20, success_rate: 30 },
                community: true,
            }),
        ];
        const [, status] = modelScopeOptions(
            catalog,
            "source:official status:degraded",
        );
        expect(
            status.options.filter((o) => !o.disabled).map((o) => o.value),
        ).toEqual(["degraded"]);
        expect(matches(catalog[0], "status:degraded")).toBe(true);
        expect(matches(catalog[1], "status:down")).toBe(true);
    });

    it("changes source and resets status without losing the text or other filters", () => {
        const query =
            "source:official status:all fox access:quest status:healthy";
        const [source, status] = modelScopeOptions([], query);
        expect(source.options.find((item) => item.active)?.value).toBe(
            "official",
        );
        expect(
            status.options
                .filter((item) => item.active)
                .map((item) => item.value),
        ).toEqual(["healthy"]);
        const switched = modelQueryAfterToggle(query, "source", "community");
        expect(modelQueryAfterToggle(switched, "status", "all")).toBe(
            "source:community status:all fox access:quest",
        );
    });

    it("replaces a single choice and toggles it off without losing search terms", () => {
        const query =
            "fox source:official access:free publisher:openai status:all";
        const paid = modelQueryAfterToggle(query, "access", "paid");
        expect(paid).toBe(
            "fox source:official publisher:openai status:all access:paid",
        );
        const changed = modelQueryAfterToggle(paid, "publisher", "google");
        expect(modelQueryAfterToggle(changed, "publisher", "google")).toBe(
            "fox source:official status:all access:paid",
        );
    });

    it("combines capabilities and removes an equivalent typed filter", () => {
        const query = modelQueryAfterToggle(
            "fox capability:web_search",
            "capability",
            "reasoning",
        );
        const candidate = model({ name: "fox", capabilities: ["web_search"] });
        expect(matches(candidate, query)).toBe(false);
        expect(
            matches(
                { ...candidate, capabilities: ["web_search", "reasoning"] },
                query,
            ),
        ).toBe(true);
        expect(modelQueryAfterToggle(query, "capability", "web-search")).toBe(
            "fox capability:reasoning",
        );
    });

    it("lists available choices and keeps selected filters removable when the tab changes", () => {
        const candidate = model({
            publisher: "Black Forest Labs",
            capabilities: ["web_search"],
        });
        const [, features, access, publishers] = modelFilterOptions(
            [candidate, candidate],
            "access:paid capability:web_search",
        );
        expect(access.options).toEqual([
            { value: "free", label: "Free", active: false, disabled: true },
            { value: "paid", label: "Paid", active: true, disabled: false },
            { value: "quest", label: "Quest", active: false, disabled: false },
        ]);
        expect(features.options).toEqual([
            {
                value: "web-search",
                label: "Web search",
                active: true,
                disabled: false,
            },
        ]);
        expect(publishers.options).toEqual([
            {
                value: "black-forest-labs",
                label: "Black Forest Labs",
                active: false,
                disabled: true,
            },
        ]);
    });
});

describe("filter combinations", () => {
    it("keeps unavailable features and inputs visible across sources", () => {
        const catalog = [
            model({
                type: "image",
                inputModalities: ["text", "image"],
                shortcuts: ["edit", "4k", "720p", "1080p", "2k"],
            }),
            model({
                type: "image",
                inputModalities: ["text"],
                community: true,
            }),
        ];
        const [inputs, features] = modelFilterOptions(
            catalog,
            "source:community",
        );
        expect(
            inputs.options.filter((o) => !o.disabled).map((o) => o.value),
        ).toEqual(["text"]);
        expect(inputs.options.find((o) => o.value === "image")?.disabled).toBe(
            true,
        );
        expect(
            features.options.filter((o) => o.disabled).map((o) => o.label),
        ).toEqual(["720p", "1080p", "2K", "4K", "Edit"]);
        expect(matchingModelCategories(catalog, "source:community")).toEqual(
            new Set(["image", "all"]),
        );
    });

    it("combines input requirements independently from outputs and category filters", () => {
        const both = model({ type: "3d", inputModalities: ["text", "image"] });
        const text = model({
            type: "image",
            inputModalities: ["text"],
            outputModalities: ["image"],
        });
        const query = modelQueryAfterToggle("input:text", "input", "image");
        expect(matches(both, query)).toBe(true);
        expect(matches(text, query)).toBe(false);
        expect(modelQueryAfterToggle(query, "input", "text")).toBe(
            "input:image",
        );
        expect(getModelQuerySuggestions("input:i", [both, text])).toEqual([
            "input:image ",
        ]);
        expect(
            clearModelShortcuts(`${query} capability:extend capability:1080p`),
        ).toBe(query);
    });

    it("only suggests filter values that keep a match in the current category", () => {
        const catalog = [
            model({ name: "fox", publisher: "Studio", paidOnly: true }),
            model({
                name: "owl",
                publisher: "Other",
                free: true,
                community: true,
            }),
        ];
        const choices = (key: "access" | "source" | "status" | "publisher") =>
            catalogFilterSuggestions(
                catalog,
                "fox source:official status:all",
                { key, value: "", index: 3 },
            );
        expect(choices("access")).toEqual(["access:paid "]);
        expect(choices("source")).toEqual(["source:official "]);
        expect(choices("status")).toEqual(["status:unknown "]);
        expect(choices("publisher")).toEqual(["publisher:studio "]);
    });

    it("checks source and status switches against all the remaining filters", () => {
        const catalog = [
            model({ name: "studio/fox", shortcuts: ["fast"] }),
            model({
                name: "community/alice/fox",
                community: true,
                health: { status: "healthy", requests: 5, success_rate: 100 },
            }),
            model({
                name: "community/alice/cat",
                community: true,
                shortcuts: ["fast"],
            }),
        ];
        const [source, status] = modelScopeOptions(
            catalog,
            "fox source:official status:all capability:fast",
        );
        expect(
            source.options.find((o) => o.value === "community")?.disabled,
        ).toBe(true);
        expect(
            status.options.find((o) => o.value === "healthy")?.disabled,
        ).toBe(true);
        const [switchSource] = modelScopeOptions(
            catalog,
            "fox source:official status:all",
        );
        expect(
            switchSource.options.find((o) => o.value === "community")?.disabled,
        ).toBe(false);
        const [, switchStatus] = modelScopeOptions(
            catalog,
            "fox source:community status:all",
        );
        expect(
            switchStatus.options.find((o) => o.value === "healthy")?.disabled,
        ).toBe(false);
    });

    it("keeps a valid way out of a conflicting saved filter", () => {
        const [source, status] = modelScopeOptions(
            [model({ shortcuts: ["fast"] })],
            "source:community capability:fast",
        );
        expect(
            source.options.find((o) => o.value === "official")?.disabled,
        ).toBe(false);
        expect(
            status.options.find((o) => o.value === "healthy")?.disabled,
        ).toBe(true);
    });

    it("checks category destinations after removing only category-specific features", () => {
        const catalog = [
            model({ type: "text", publisher: "Studio" }),
            model({ type: "image", publisher: "Other", shortcuts: ["edit"] }),
            model({ type: "video", publisher: "Studio", agent: true }),
        ];
        const next = matchingModelCategories(
            catalog,
            "source:official publisher:studio capability:edit",
        );
        expect(next).toEqual(new Set(["all", "text"]));
        expect(matchingModelCategories(catalog, "missing")).toEqual(new Set());
    });
    const models = [
        model({
            publisher: "Studio",
            paidOnly: true,
            capabilities: ["reasoning"],
        }),
        model({ publisher: "Other", capabilities: ["web_search"] }),
        model({ publisher: "Both", paidOnly: true }),
        model({ publisher: "Both" }),
    ];

    it("checks Access and Publisher in both directions and allows switching either selection", () => {
        const [, , access, publishers] = modelFilterOptions(
            models,
            "publisher:studio access:paid",
        );
        expect(access.options.find((o) => o.value === "quest")?.disabled).toBe(
            true,
        );
        expect(
            publishers.options.find((o) => o.value === "other")?.disabled,
        ).toBe(true);
        expect(
            publishers.options.find((o) => o.value === "both")?.disabled,
        ).toBe(false);
        const [, , otherAccess, otherPublishers] = modelFilterOptions(
            models,
            "publisher:both access:quest",
        );
        expect(
            otherAccess.options.find((o) => o.value === "paid")?.disabled,
        ).toBe(false);
        expect(
            otherPublishers.options.find((o) => o.value === "studio")?.disabled,
        ).toBe(true);
    });

    it("keeps conflicting typed selections removable and accounts for combined capabilities", () => {
        const groups = modelFilterOptions(
            models,
            "publisher:studio access:quest",
        );
        for (const key of ["publisher", "access"]) {
            expect(
                groups
                    .find((group) => group.key === key)
                    ?.options.find((o) => o.active)?.disabled,
            ).toBe(false);
        }
        const [, capabilities] = modelFilterOptions(
            models,
            "capability:reasoning",
        );
        expect(
            capabilities.options.find((o) => o.value === "web-search")
                ?.disabled,
        ).toBe(true);
    });
});

describe("category shortcuts", () => {
    const models = [
        model({
            type: "video",
            publisher: "Studio",
            paidOnly: true,
            shortcuts: ["audio_output", "fast"],
        }),
        model({
            type: "video",
            publisher: "Other",
            free: true,
            shortcuts: ["end_frame"],
        }),
    ];

    it("combines compatible features using stable URL keys and removes them individually", () => {
        const base = "publisher:studio";
        const query = modelQueryAfterToggle(base, "capability", "audio-output");
        const combined = modelQueryAfterToggle(query, "capability", "fast");
        expect(combined).toBe(
            "publisher:studio capability:audio-output capability:fast",
        );
        expect(matches(models[0], combined)).toBe(true);
        expect(matches(models[1], combined)).toBe(false);
        const [, features] = modelFilterOptions(models, combined);
        expect(
            features.options.filter((o) => o.active).map((o) => o.label),
        ).toEqual(["With sound", "Fast"]);
        expect(modelQueryAfterToggle(combined, "capability", "fast")).toBe(
            query,
        );
        const frames = modelQueryAfterToggle("", "capability", "end-frame");
        expect(matches(models[0], frames)).toBe(false);
        expect(matches(models[1], frames)).toBe(true);
    });

    it("keeps typed features visible until removed or the category changes", () => {
        const base =
            "source:community status:healthy fox access:paid publisher:studio capability:web-search";
        const query = `${base} capability:edit capability:4k`;
        expect(clearModelShortcuts(query)).toBe(base);
        const [, features] = modelFilterOptions(models, query);
        expect(
            features.options
                .filter((o) => o.active && !o.disabled)
                .map((o) => o.value),
        ).toEqual(["4k", "edit", "web-search"]);
    });

    it("only offers matching access and publishers while keeping selected filters removable", () => {
        const [, capabilities, access, publishers] = modelFilterOptions(
            models,
            "capability:audio_output",
        );
        expect(
            access.options
                .filter((option) => !option.disabled)
                .map((option) => option.value),
        ).toEqual(["paid"]);
        expect(
            capabilities.options.find((o) => o.value === "end-frame")?.disabled,
        ).toBe(true);
        expect(
            modelFilterOptions(models, "publisher:other")[1].options.find(
                (o) => o.value === "audio-output",
            )?.disabled,
        ).toBe(true);
        expect(
            publishers.options
                .filter((option) => !option.disabled)
                .map((option) => option.label),
        ).toEqual(["Studio"]);
        expect(
            modelFilterOptions(models, "capability:end-frame access:paid")[2]
                .options,
        ).toContainEqual({
            value: "paid",
            active: true,
            disabled: false,
            label: "Paid",
        });
        expect(matches(models[1], "access:quest")).toBe(false);
        expect(matches(models[1], "access:free")).toBe(true);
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
            "input:",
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
            "input:",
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
