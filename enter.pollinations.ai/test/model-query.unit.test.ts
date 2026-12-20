import { describe, expect, it } from "vitest";
import {
    clearModelShortcuts,
    ensureModelQueryDefaults,
    getModelQueryDraftFilter,
    getModelQueryDraftSuggestionValue,
    getModelQueryFilterTokens,
    getModelQuerySuggestions,
    getModelQueryVisibleSearch,
    MODEL_PAGE_QUERY_FILTER_KEYS,
    matchesModelQuery,
    modelFilterOptions,
    modelQueryAfterToggle,
    modelShortcutOptions,
    parseModelQuery,
    removeModelQueryFilterToken,
    replaceModelQueryFilterToken,
    selectModelShortcut,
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
        "status:healthy ",
        "status:reliable ",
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

describe("clickable model filters", () => {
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
        expect(
            modelFilterOptions(
                [candidate, candidate],
                "access:paid capability:web_search",
            ),
        ).toEqual([
            {
                key: "access",
                options: [
                    {
                        value: "paid",
                        active: true,
                        disabled: false,
                        label: "Paid",
                    },
                    {
                        value: "quest",
                        active: false,
                        disabled: false,
                        label: "Quest",
                    },
                ],
            },
            {
                key: "capability",
                options: [
                    {
                        value: "web-search",
                        active: true,
                        disabled: false,
                        label: "Web search",
                    },
                ],
            },
            {
                key: "publisher",
                options: [
                    {
                        value: "black-forest-labs",
                        active: false,
                        disabled: true,
                        label: "Black Forest Labs",
                    },
                ],
            },
        ]);
    });
});

describe("filter combinations", () => {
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
        const [access, , publishers] = modelFilterOptions(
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
        const [otherAccess, , otherPublishers] = modelFilterOptions(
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

    it("uses stable URL keys and replaces only the shortcut", () => {
        const base = "fox publisher:studio capability:reasoning";
        const query = selectModelShortcut(base, "audio_output");
        expect(query).toBe(`${base} capability:audio-output`);
        expect(
            modelShortcutOptions(models, "video", query).filter(
                (option) => option.active,
            ),
        ).toEqual([
            {
                value: "audio_output",
                label: "With sound",
                active: true,
                disabled: false,
            },
        ]);
        expect(selectModelShortcut(query, "fast")).toBe(
            `${base} capability:fast`,
        );
        expect(selectModelShortcut(query, "all")).toBe(base);
        const frames = selectModelShortcut("", "end_frame");
        expect(matches(models[0], frames)).toBe(false);
        expect(matches(models[1], frames)).toBe(true);
    });

    it("clears every shortcut on a category change and on All, even on a different tab", () => {
        const base =
            "source:community status:healthy fox access:paid publisher:studio capability:web-search";
        const query = `${base} capability:edit capability:4k`;
        expect(clearModelShortcuts(query)).toBe(base);
        expect(selectModelShortcut(query, "all")).toBe(base);
        expect(
            modelShortcutOptions(models, "video", query)
                .filter((option) => option.active)
                .map((option) => option.value),
        ).toEqual(["4k", "edit"]);
    });

    it("only offers matching access and publishers while keeping selected filters removable", () => {
        const [access, capabilities, publishers] = modelFilterOptions(
            models,
            "capability:audio_output",
        );
        expect(
            access.options
                .filter((option) => !option.disabled)
                .map((option) => option.value),
        ).toEqual(["paid"]);
        expect(capabilities.options).toEqual([]);
        expect(
            modelShortcutOptions(models, "video", "publisher:other").find(
                (option) => option.value === "audio_output",
            )?.disabled,
        ).toBe(true);
        expect(
            publishers.options
                .filter((option) => !option.disabled)
                .map((option) => option.label),
        ).toEqual(["Studio"]);
        expect(
            modelFilterOptions(models, "capability:end-frame access:paid")[0]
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
