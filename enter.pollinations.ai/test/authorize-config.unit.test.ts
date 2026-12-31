import {
    keyAllowsEntry,
    readModelSelection,
    writeModelSelection,
} from "@frontend/components/keys/model-selection.ts";
import { categoryModelsLabel } from "@frontend/components/models/model-categories.ts";
import {
    DEFAULT_CONSENT_BUDGET,
    DEFAULT_CONSENT_EXPIRY_DAYS,
    expiryDaysToExpiresIn,
    getAuthorizeInitialPermissions,
    getGrantedOAuthScope,
    getPreselectedConsentPermissions,
    MAX_LINK_CONSENT_BUDGET,
    parseScopeList,
    sanitizeAuthorizeAccountPermissions,
} from "@shared/auth/authorize-config.ts";
import { parseAuthorizeRedirectUrl } from "@shared/auth/redirect-uri.ts";
import { MODEL_CATEGORIES } from "@shared/registry/registry.ts";
import { describe, expect, it } from "vitest";

describe("parseScopeList", () => {
    it("reads space or comma separated strings", () => {
        expect(parseScopeList("usage keys")).toEqual(["usage", "keys"]);
        expect(parseScopeList("usage,keys")).toEqual(["usage", "keys"]);
        expect(parseScopeList("")).toBeNull();
    });

    it("reads the array the router decodes from a navigate() search", () => {
        expect(parseScopeList(["usage", "keys"])).toEqual(["usage", "keys"]);
        expect(parseScopeList([1, "usage"])).toEqual(["usage"]);
        expect(parseScopeList([])).toBeNull();
    });
});

describe("getGrantedOAuthScope", () => {
    it.each([
        [[], [], undefined],
        [["generate"], [], "generate"],
        [["generate", "usage", "keys"], ["usage"], "generate usage"],
        [["usage"], [], ""],
        [["unknown"], [], ""],
    ])("echoes granted scopes for %j", (requested, granted, expected) => {
        expect(getGrantedOAuthScope(new Set(requested), granted)).toBe(
            expected,
        );
    });
});

describe("getAuthorizeInitialPermissions", () => {
    it("uses the consent defaults when url params are absent", () => {
        expect(getAuthorizeInitialPermissions({})).toEqual({
            allowedModels: undefined,
            pollenBudget: DEFAULT_CONSENT_BUDGET,
            expiryDays: DEFAULT_CONSENT_EXPIRY_DAYS,
            accountPermissions: null,
        });
    });

    it("keeps optional permissions from the url in state", () => {
        expect(
            getAuthorizeInitialPermissions({
                models: ["black-forest-labs/flux.1-schnell"],
                budget: 2,
                expiry: 3,
                permissions: ["usage", "profile"],
            }),
        ).toEqual({
            allowedModels: ["black-forest-labs/flux.1-schnell"],
            pollenBudget: 2,
            expiryDays: 3,
            accountPermissions: ["usage", "profile"],
        });
    });

    it("drops legacy balance scope after the merge with usage", () => {
        expect(
            getAuthorizeInitialPermissions({
                permissions: ["balance", "usage"],
            }),
        ).toEqual({
            allowedModels: undefined,
            pollenBudget: DEFAULT_CONSENT_BUDGET,
            expiryDays: DEFAULT_CONSENT_EXPIRY_DAYS,
            accountPermissions: ["usage"],
        });
    });

    it("preserves an explicit unrestricted model selection", () => {
        expect(
            getAuthorizeInitialPermissions({
                models: null,
            }),
        ).toEqual({
            allowedModels: null,
            pollenBudget: DEFAULT_CONSENT_BUDGET,
            expiryDays: DEFAULT_CONSENT_EXPIRY_DAYS,
            accountPermissions: null,
        });
    });

    // A link can ask for key management or sandboxes, but the user must tick
    // them: people tend to click "Allow" without reading.
    it("leaves keys and machines unticked when a link requests them", () => {
        expect(
            getAuthorizeInitialPermissions({
                permissions: ["usage", "keys", "machines"],
            }).accountPermissions,
        ).toEqual(["usage"]);
        expect(
            getAuthorizeInitialPermissions({ permissions: ["keys"] })
                .accountPermissions,
        ).toBeNull();
        expect(getPreselectedConsentPermissions(["machines"])).toBeNull();
    });

    it("caps the budget a link can pre-fill", () => {
        expect(
            getAuthorizeInitialPermissions({ budget: 100_000 }).pollenBudget,
        ).toBe(MAX_LINK_CONSENT_BUDGET);
        expect(getAuthorizeInitialPermissions({ budget: 2 }).pollenBudget).toBe(
            2,
        );
    });

    it("never pre-fills a negative budget", () => {
        expect(
            getAuthorizeInitialPermissions({ budget: -5 }).pollenBudget,
        ).toBe(0);
    });

    it("preserves a zero budget instead of falling back to the default", () => {
        expect(
            getAuthorizeInitialPermissions({
                budget: 0,
            }),
        ).toEqual({
            allowedModels: undefined,
            pollenBudget: 0,
            expiryDays: DEFAULT_CONSENT_EXPIRY_DAYS,
            accountPermissions: null,
        });
    });
});

describe("expiryDaysToExpiresIn", () => {
    it("converts the consent default to seconds", () => {
        expect(expiryDaysToExpiresIn(DEFAULT_CONSENT_EXPIRY_DAYS)).toBe(
            DEFAULT_CONSENT_EXPIRY_DAYS * 24 * 60 * 60,
        );
        expect(expiryDaysToExpiresIn(0.5)).toBe(43200);
    });

    it("means no expiry only when the field is empty", () => {
        expect(expiryDaysToExpiresIn(null)).toBeUndefined();
        expect(expiryDaysToExpiresIn(undefined)).toBeUndefined();
    });

    it("keeps every fractional day the field accepts", () => {
        expect(expiryDaysToExpiresIn(0.25)).toBe(21600);
        expect(expiryDaysToExpiresIn(0.1)).toBe(8640);
        expect(expiryDaysToExpiresIn(1.5)).toBe(129600);
        expect(expiryDaysToExpiresIn(30.5)).toBe(2635200);
    });

    // The bug: a fraction that doesn't land on a whole second failed the
    // server's .int() check, so the request 400'd instead of creating a key.
    it("rounds a mid-second fraction to whole seconds", () => {
        expect(expiryDaysToExpiresIn(0.123456)).toBe(10667);
        expect(expiryDaysToExpiresIn(0.0001)).toBe(9);
    });

    // Left invalid on purpose. The server already rejects these, and turning
    // them into "no expiry" here would hand back a key that never expires.
    it("leaves a non-positive expiry for the server to reject", () => {
        expect(expiryDaysToExpiresIn(0)).toBe(0);
        expect(expiryDaysToExpiresIn(-7)).toBe(-604800);
    });
});

describe("sanitizeAuthorizeAccountPermissions", () => {
    it("allows only the consent permission set", () => {
        expect(
            sanitizeAuthorizeAccountPermissions([
                "offline_access",
                "usage",
                "profile",
                "keys",
                "usage",
                "admin",
            ]),
        ).toEqual(["usage", "profile", "keys"]);
    });

    it("returns null when no safe permissions remain", () => {
        expect(
            sanitizeAuthorizeAccountPermissions(["admin", "offline_access"]),
        ).toBeNull();
    });
});

describe("model category selection", () => {
    it("keeps model IDs beside categories so a save never widens them", () => {
        const selection = readModelSelection([
            "flux-schnell",
            "audio",
            "community/alice/private",
        ]);
        expect([...selection.categories]).toEqual(["audio"]);
        expect(selection.models).toEqual([
            "flux-schnell",
            "community/alice/private",
        ]);
        selection.categories.add("text");
        expect(writeModelSelection(selection)).toEqual([
            "text",
            "audio",
            "flux-schnell",
            "community/alice/private",
        ]);
    });

    it("stores every category as all models and keeps none distinct", () => {
        const all = readModelSelection(null);
        expect([...all.categories].sort()).toEqual(
            [...MODEL_CATEGORIES].sort(),
        );
        expect(writeModelSelection(all)).toBeNull();
        expect(
            writeModelSelection({
                categories: new Set(),
                mcpServers: new Set(),
                models: [],
            }),
        ).toEqual([]);
    });

    it("counts safety as selected with text but never stores it unasked", () => {
        const withoutSafety = readModelSelection(null);
        withoutSafety.categories.delete("safety");
        expect(writeModelSelection(withoutSafety)).toBeNull();
        withoutSafety.categories.delete("image");
        expect(writeModelSelection(withoutSafety)).not.toContain("safety");

        const withoutText = readModelSelection(null);
        withoutText.categories.delete("text");
        withoutText.categories.delete("safety");
        expect(writeModelSelection(withoutText)).not.toBeNull();
    });
});

describe("grant requests", () => {
    it("treats safety as allowed by text, but not text by safety", () => {
        const guard = "qwen/qwen3guard-gen-8b";
        expect(keyAllowsEntry(["text"], "safety")).toBe(true);
        expect(keyAllowsEntry(["text"], guard, "safety")).toBe(true);
        expect(keyAllowsEntry(["safety"], "text")).toBe(false);
        expect(keyAllowsEntry(["safety"], "openai", "text")).toBe(false);
        expect(keyAllowsEntry(["image"], "safety")).toBe(false);
        expect(keyAllowsEntry(["image"], guard, "safety")).toBe(false);
        expect(keyAllowsEntry(["image", guard], guard)).toBe(true);
        expect(keyAllowsEntry([], "text")).toBe(false);
        expect(keyAllowsEntry(null, "text")).toBe(true);
    });

    it("says that text includes the safety models", () => {
        expect(categoryModelsLabel("text")).toBe(
            "Text models, including Safety models",
        );
        expect(categoryModelsLabel("safety")).toBe("Safety models");
        expect(categoryModelsLabel("image")).toBe("Image models");
    });
});

describe("parseAuthorizeRedirectUrl", () => {
    it.each([
        "https://app.example/callback?x=1",
        "http://localhost:5173/",
        "http://127.0.0.1:8080/cb",
        "http://[::1]:3000/cb",
        "myapp://callback",
    ])("accepts %s", (url) => {
        expect(parseAuthorizeRedirectUrl(url)?.href).toBe(new URL(url).href);
    });

    it.each([
        " JavaScript:void(0)",
        "java\tscript://app.example/%0avoid(0)",
        "data:text/html,hello",
        "file:///C:/app/index.html",
        "not a url",
    ])("rejects %j", (url) => {
        expect(parseAuthorizeRedirectUrl(url)).toBeNull();
    });
});
