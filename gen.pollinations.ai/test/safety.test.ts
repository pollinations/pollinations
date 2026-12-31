import {
    createExecutionContext,
    waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
    createBalanceCheckResult,
    getUserBalance,
} from "@shared/billing/balance.ts";
import { INTERNAL_AUTOMATION_USER_ID } from "@shared/billing/internal-automation.ts";
import {
    communityEndpointPrices,
    communityModelDefinition,
    type ProxyCommunityEndpointRuntime,
} from "@shared/community-endpoints.ts";
import { handleError } from "@shared/error.ts";
import { priceSafetyScan } from "@shared/registry/safety-pricing.ts";
import type { CreateChatCompletionRequest } from "@shared/schemas/openai.ts";
import {
    parseSafeFeatures,
    SAFETY_FEATURES,
    SAFETY_HEADER_NAME,
    SafeSchema,
    type SafetyFeature,
} from "@shared/schemas/safety.ts";
import { encryptSecret } from "@shared/secret-encryption.ts";
import {
    createTestApiKey,
    createTestUser,
} from "@shared/test/fixtures/index.ts";
import { drizzle } from "drizzle-orm/d1";
import { Hono, type MiddlewareHandler } from "hono";
import {
    afterEach,
    beforeEach,
    describe,
    expect,
    it,
    type Mock,
    vi,
} from "vitest";
import type { Env } from "@/env.ts";
import {
    authFromSnapshot,
    type GenerationAuthSnapshot,
} from "@/middleware/auth.ts";
import type { LoggerVariables } from "@/middleware/logger.ts";
import { imageCache, imageExecutionCache } from "@/middleware/media-cache.ts";
import type { ModelVariables } from "@/middleware/model.ts";
import { getRequiredSafetyFeatures } from "@/middleware/model.ts";
import { applySafetyToInput, withSafetyHeaders } from "@/middleware/safety.ts";
import { applySafetyToResponseRequest } from "@/text/responses/safety.ts";
import type { BedrockResponse } from "@/utils/bedrock-guardrail.ts";
import { generateCacheKey as generateMediaCacheKey } from "@/utils/media-cache.ts";
import {
    generateCacheKey as generateTextCacheKey,
    prepareMetadata as prepareTextCacheMetadata,
} from "@/utils/text-cache.ts";
import { fallbackCandidates } from "../src/fallback.ts";
import { balance as balanceMiddleware } from "../src/middleware/balance.ts";
import { generateChatCompletion } from "../src/routes/generation-handlers.ts";
import {
    prepareOpenAIImageEdit,
    prepareOpenAIImageGeneration,
} from "../src/routes/images.ts";
import {
    checkBalance,
    requireModelAttemptAccess,
} from "../src/utils/generation-access.ts";
import { reserveFunds } from "../src/utils/wallet-hold.ts";

const testLog = {
    getChild: () => testLog,
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as LoggerVariables["log"];

let guardrailResponse: BedrockResponse;
let fetchMock: Mock<typeof fetch>;

const configuredEnv = {
    AWS_ACCESS_KEY_ID: "test-access-key",
    AWS_SECRET_ACCESS_KEY: "test-secret-key",
    AWS_REGION: "us-east-1",
    BEDROCK_GUARDRAIL_ID: "test-guardrail",
    BEDROCK_GUARDRAIL_VERSION: "1",
    BEDROCK_SENSITIVE_GUARDRAIL_ID: "test-sensitive-guardrail",
    BEDROCK_SENSITIVE_GUARDRAIL_VERSION: "1",
} as CloudflareBindings;

function calledGuardrail() {
    const url = String(
        fetchMock.mock.lastCall?.[0] instanceof Request
            ? fetchMock.mock.lastCall[0].url
            : fetchMock.mock.lastCall?.[0],
    );
    return url.match(/\/guardrail\/([^/]+)\//)?.[1];
}

function safetyApp(
    requiredSafetyFeatures: ModelVariables["model"]["definition"]["requiredSafetyFeatures"] = [],
    userId?: string,
) {
    return new Hono<Env>()
        .use("*", async (c, next) => {
            c.set("log", testLog);
            c.set("requestId", "test-request");
            // These tests cover scanning; the scan fee tests use a funded payer.
            c.set("safetyScanSettled", true);
            if (userId) {
                c.set("auth", {
                    user: { id: userId },
                } as Env["Variables"]["auth"]);
            }
            c.set("model", {
                requested: "test-model",
                resolved: "test-model",
                definition: {
                    requiredSafetyFeatures,
                } as ModelVariables["model"]["definition"],
            });
            await next();
        })
        .get("/scan/:text", async (c) => {
            const text = await applySafetyToInput(c, c.req.param("text"));
            return withSafetyHeaders(c, new Response(text));
        })
        .post("/texts", async (c) => {
            const body = await c.req.json<{
                texts: string[];
                safe?: "privacy";
            }>();
            const texts = await applySafetyToInput(c, body.texts, body.safe);
            return withSafetyHeaders(c, Response.json(texts));
        })
        .post("/chat", async (c) => {
            const body = await c.req.json();
            const safeBody = await applySafetyToInput(
                c,
                body as CreateChatCompletionRequest & Record<string, unknown>,
            );
            return withSafetyHeaders(c, Response.json(safeBody));
        })
        .post("/responses", async (c) => {
            const body = await c.req.json();
            const safeBody = await applySafetyToResponseRequest(
                c,
                body as Parameters<typeof applySafetyToResponseRequest>[1],
            );
            return withSafetyHeaders(c, Response.json(safeBody));
        });
}

function intervened(
    assessment: NonNullable<BedrockResponse["assessments"]>[0],
    outputs?: BedrockResponse["outputs"],
): BedrockResponse {
    return {
        action: "GUARDRAIL_INTERVENED",
        assessments: [assessment],
        outputs,
    };
}

describe("safety schema", () => {
    it("expands aliases", () => {
        expect(parseSafeFeatures("true")).toEqual(
            new Set(["privacy", "secrets"]),
        );
        expect(parseSafeFeatures("nsfw")).toEqual(
            new Set(["sexual", "violence"]),
        );
    });

    it("rejects unknown safe tokens", () => {
        const result = SafeSchema.safeParse("privacy,saef");
        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error.issues[0].message).toContain("Valid:");
        }
    });

    it("coerces boolean values", () => {
        expect(SafeSchema.parse(true)).toBe("true");
        expect(SafeSchema.parse(false)).toBe("false");
    });

    it("accepts string no-op values for compatibility", () => {
        expect(SafeSchema.parse("false")).toBe("false");
        expect(SafeSchema.parse("0")).toBe("0");
        expect(parseSafeFeatures("false")).toEqual(new Set());
        expect(parseSafeFeatures("0")).toEqual(new Set());
    });
});

// The Bedrock-backed tests sign requests with AWS SigV4 (WebCrypto HMAC-SHA256)
// inside the workerd runtime; that crypto path can take several seconds on a cold
// or loaded runtime, so give these blocks generous headroom over the 5s default.
describe("applySafetyToInput text", { timeout: 30000 }, () => {
    beforeEach(() => {
        guardrailResponse = { action: "NONE", assessments: [] };
        fetchMock = vi.fn<typeof fetch>(async () =>
            Response.json(guardrailResponse),
        );
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // A community model whose publisher requires `features`, or an official
    // model when `official` is set, called by a payer with `balance`. `legacy`
    // calls the Legacy Image API's model with its key. `questList` gives the
    // balance as both quest and paid credit and lists a paid-only model
    // before a free one.
    // `keyBudget` calls through a key with that budget.
    async function scanApp(
        features: SafetyFeature[],
        {
            bindings = {},
            official = false,
            balance = 1,
            legacy = false,
            questList = false,
            keyBudget,
            nullQuest = false,
        }: {
            bindings?: Partial<CloudflareBindings>;
            official?: boolean;
            balance?: number;
            legacy?: boolean;
            questList?: boolean;
            keyBudget?: number;
            /** The auth snapshot carries the wallet, with a NULL quest
             * balance, and the scan runs before admission reads it. */
            nullQuest?: boolean;
        } = {},
    ) {
        const wallet = questList
            ? { tierBalance: balance, packBalance: balance }
            : { tierBalance: 0, packBalance: balance };
        const payer = await createTestUser({
            ...wallet,
            ...(legacy && { id: INTERNAL_AUTOMATION_USER_ID }),
        });
        const owner = await createTestUser({ packBalance: 1 });
        const key =
            keyBudget === undefined
                ? undefined
                : await createTestApiKey({
                      userId: payer,
                      pollenBudget: keyBudget,
                  });
        const app = new Hono<Env>()
            .use(
                "*",
                authFromSnapshot({
                    user: {
                        id: payer,
                        tier: "seed",
                        ...(nullQuest && {
                            tierBalance: null,
                            packBalance: balance,
                            questPollenRestricted: false,
                        }),
                    },
                    ...(legacy && {
                        apiKey: {
                            id: "lIa3Q9Wdq2jAw1mkdI38g5zpsaZr45qz",
                        } as GenerationAuthSnapshot["apiKey"],
                    }),
                    ...(key && {
                        apiKey: {
                            id: key.id,
                            pollenBalance: keyBudget,
                        } as GenerationAuthSnapshot["apiKey"],
                    }),
                }),
            )
            .use("*", async (c, next) => {
                c.set("requestId", crypto.randomUUID());
                c.set("log", testLog);
                await next();
            })
            .use("*", balanceMiddleware)
            .use("*", async (c, next) => {
                const model = legacy ? "lykon/dreamshaper-8-lcm" : "test/safe";
                c.set("model", {
                    resolved: model,
                    requested: questList ? `${model},test/free` : model,
                    definition: {
                        requiredSafetyFeatures: features,
                        paidOnly: questList,
                        cost: { completionTextTokens: 0.00001 },
                    },
                    fallbackEntries: questList
                        ? [{ id: "test/free", definition: {} }]
                        : [],
                    ...(!official && {
                        communityEndpoint: {
                            requiredSafetyFeatures: features,
                            ownerUserId: owner,
                        },
                    }),
                } as unknown as ModelVariables["model"]);
                // Admission reads the wallet once; later checks reuse that read.
                // A list led by a paid-only model hides quest credit there.
                if (!nullQuest)
                    c.var.balance.balanceCheckResult = createBalanceCheckResult(
                        await c.var.balance.getBalance(payer),
                        questList,
                    );
                await next();
            })
            .post("/scan", async (c) => {
                const texts = await c.req.json<string[]>();
                return c.json(await applySafetyToInput(c, texts));
            })
            // Scans, checks the balance again as each model in a caller's list
            // does, then sets aside an unsized generation.
            .post("/generate", async (c) => {
                await applySafetyToInput(c, await c.req.json<string[]>());
                await checkBalance(c.var, c.env, c.var.model, true);
                return c.json(await reserveFunds(c, false, { atLeast: 0 }));
            })
            // Scans, then admits the model's first attempt.
            .post("/attempt", async (c) => {
                await applySafetyToInput(c, await c.req.json<string[]>());
                await requireModelAttemptAccess(
                    c,
                    fallbackCandidates(c.var.model)[0],
                );
                return c.json({ admitted: true });
            })
            .onError(handleError);
        const scan = async (texts: string[], safe = "", path = "scan") => {
            const ctx = createExecutionContext();
            const r = await app.request(
                `https://gen.pollinations.ai/${path}?safe=${safe}`,
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(texts),
                },
                {
                    ...env,
                    ...configuredEnv,
                    BEDROCK_SENSITIVE_MESSAGE_CACHE: "on",
                    ...bindings,
                } as CloudflareBindings,
                ctx,
            );
            await waitOnExecutionContext(ctx);
            return r;
        };
        return { payer, owner, scan };
    }

    const scanReceipts = () =>
        fetchMock.mock.calls.flatMap(([input, init]) => {
            if (
                input !== env.TINYBIRD_INGEST_URL ||
                typeof init?.body !== "string"
            )
                return [];
            const receipt = JSON.parse(init.body);
            return receipt.eventType === "safety.scan" ? [receipt] : [];
        });

    it("charges the requesting wallet once for a blocked publisher scan and zero for fully reused checks", async () => {
        const { payer, owner, scan } = await scanApp(["privacy", "secrets"]);
        const db = drizzle(env.DB);
        guardrailResponse = {
            ...intervened({
                sensitiveInformationPolicy: {
                    regexes: [
                        { name: "POLLINATIONS_SECRET_KEY", action: "BLOCKED" },
                    ],
                },
            }),
            usage: {
                sensitiveInformationPolicyUnits: 1,
                contentPolicyUnits: 3,
            },
        };
        expect((await scan(["example credential"])).status).toBe(400);
        expect((await getUserBalance(db, payer)).packBalance).toBe(0.9999);

        guardrailResponse = {
            action: "NONE",
            usage: { sensitiveInformationPolicyUnits: 1 },
        };
        const conversation = ["hello", "world"];
        expect((await scan(conversation)).status).toBe(200);
        expect((await scan(conversation)).status).toBe(200);
        expect((await getUserBalance(db, payer)).packBalance).toBe(0.9998);
        const receipts = scanReceipts();
        expect(receipts).toHaveLength(2);
        for (const receipt of receipts) {
            expect(receipt.requestPath).toBe("/scan");
            expect(receipt.devPrice).toBe(receipt.totalPrice);
        }
        expect(receipts[0]).toMatchObject({
            userId: payer,
            responseStatus: 200,
            totalPrice: 0.0001,
            resolvedModelRequested: "pollinations/prompt-safety",
            adjustmentUnits: { "safety.sensitive.v1": 1 },
        });
        fetchMock.mockImplementationOnce(
            async () => new Response(null, { status: 403 }),
        );
        expect((await scan(["unavailable"])).status).toBe(503);
        expect((await getUserBalance(db, payer)).packBalance).toBe(0.9998);
        const holds = await env.DB.prepare(
            "SELECT COUNT(*) AS n FROM wallet_hold WHERE user_id = ?",
        )
            .bind(payer)
            .first<number>("n");
        expect(holds).toBe(0);
        expect((await getUserBalance(db, owner)).packBalance).toBe(1);
    });

    it("records sensitive units from both guardrail calls when redaction runs separately", async () => {
        const { scan } = await scanApp(["privacy", "sexual"], {
            bindings: { BEDROCK_SHIELD_INLINE: "on" },
        });
        guardrailResponse = {
            action: "NONE",
            usage: {
                sensitiveInformationPolicyUnits: 1,
                contentPolicyUnits: 1,
            },
        };
        expect((await scan(["hello"])).status).toBe(200);
        expect(scanReceipts()).toMatchObject([
            {
                adjustmentUnits: {
                    "safety.sensitive.v1": 2,
                    "safety.content.v1": 1,
                },
            },
        ]);
    });

    it("charges caller-enabled checks once per scan to the caller", async () => {
        const { payer, owner, scan } = await scanApp([]);
        const db = drizzle(env.DB);
        expect((await scan(["hello"])).status).toBe(200);
        expect(fetchMock).not.toHaveBeenCalled();

        guardrailResponse = {
            action: "NONE",
            usage: { sensitiveInformationPolicyUnits: 1 },
        };
        expect((await scan(["hello"], "privacy")).status).toBe(200);
        expect((await getUserBalance(db, payer)).packBalance).toBe(0.9999);
        expect((await getUserBalance(db, owner)).packBalance).toBe(1);
        expect(scanReceipts()).toMatchObject([
            {
                userId: payer,
                totalPrice: 0.0001,
                adjustmentUnits: { "safety.sensitive.v1": 1 },
            },
        ]);

        // A balance under the unsized hold still covers the generation after.
        const small = await scanApp([], { balance: 0.1 });
        const generation = await small.scan(["hello"], "privacy", "generate");
        expect(generation.status).toBe(200);
        expect(await generation.json()).toMatchObject({ amount: 0.0999 });

        // Also when the scan runs before admission and quest credit is NULL.
        const unread = await scanApp([], { balance: 0.1, nullQuest: true });
        const late = await unread.scan(["hello"], "privacy", "generate");
        expect(late.status).toBe(200);
        expect(await late.json()).toMatchObject({ amount: 0.0999 });
    });

    it("charges a policy the caller and publisher both select once", async () => {
        const { payer, scan } = await scanApp(["privacy"]);
        guardrailResponse = {
            action: "NONE",
            usage: { sensitiveInformationPolicyUnits: 1 },
        };
        expect((await scan(["hello"], "privacy,secrets")).status).toBe(200);
        expect((await getUserBalance(drizzle(env.DB), payer)).packBalance).toBe(
            0.9999,
        );
        expect(scanReceipts()).toMatchObject([
            { adjustmentUnits: { "safety.sensitive.v1": 1 } },
        ]);
    });

    it("keeps platform-required and legacy API checks free and refuses a paid scan without balance", async () => {
        const platform = await scanApp(["privacy"], { official: true });
        guardrailResponse = {
            action: "NONE",
            usage: { sensitiveInformationPolicyUnits: 1 },
        };
        expect((await platform.scan(["hello"])).status).toBe(200);
        expect((await platform.scan(["hello"], "privacy")).status).toBe(200);
        expect(
            (await getUserBalance(drizzle(env.DB), platform.payer)).packBalance,
        ).toBe(1);
        expect(scanReceipts()).toEqual([]);

        fetchMock.mockClear();
        const broke = await scanApp([], { balance: 0 });
        expect((await broke.scan(["hello"], "privacy")).status).toBe(402);
        expect(fetchMock).not.toHaveBeenCalled();
        expect((await broke.scan(["hello"])).status).toBe(200);

        const legacy = await scanApp([], { legacy: true, balance: 0 });
        expect((await legacy.scan(["hello"], "privacy")).status).toBe(200);
        expect(scanReceipts()).toEqual([]);
    });

    it("refuses generation once the scan spends the key's last budget", async () => {
        guardrailResponse = {
            action: "NONE",
            usage: { sensitiveInformationPolicyUnits: 1 },
        };
        const { scan } = await scanApp([], { keyBudget: 0.0001 });
        const refused = await scan(["hello"], "privacy", "attempt");
        expect(refused.status).toBe(402);
        expect(JSON.stringify(await refused.json())).toContain(
            "This key has no budget left.",
        );
    });

    it("lets quest credit pay the scan when a listed model accepts it", async () => {
        guardrailResponse = {
            action: "NONE",
            usage: { sensitiveInformationPolicyUnits: 1 },
        };
        const { payer, scan } = await scanApp([], { questList: true });
        expect((await scan(["hello"], "privacy")).status).toBe(200);
        expect(await getUserBalance(drizzle(env.DB), payer)).toMatchObject({
            tierBalance: 0.9999,
            packBalance: 1,
        });
    });

    it("bills the characters sent when the provider reports no usage", async () => {
        guardrailResponse = { action: "NONE" };
        const { payer, scan } = await scanApp([]);
        expect((await scan(["hello"], "privacy")).status).toBe(200);
        expect((await getUserBalance(drizzle(env.DB), payer)).packBalance).toBe(
            0.9999,
        );
    });

    it("caps each selected policy at the published price and omits unused policies", () => {
        const all = SAFETY_FEATURES;
        expect(priceSafetyScan(all, 1_001).price).toBe(0.0008);
        expect(priceSafetyScan(all, 100_000).price).toBe(0.02);
        expect(priceSafetyScan([], 1000, { content: 3 }).price).toBe(0);
        expect(
            priceSafetyScan(all, 1001, {
                sensitive: 5,
                content: 1,
                attack: 1,
                misconduct: 1,
            }).price,
        ).toBe(0.0005);
        expect(
            priceSafetyScan(["secrets"], 1000, { content: 2, sensitive: 0 })
                .price,
        ).toBe(0);
        // A policy the provider reported nothing for bills the characters sent.
        expect(priceSafetyScan(["secrets"], 1000, { content: 2 }).price).toBe(
            0.0001,
        );
    });

    describe("sensitive message reuse", () => {
        const bindings = {
            ...configuredEnv,
            BETTER_AUTH_SECRET: "local-safety-cache-test-key",
            BEDROCK_SENSITIVE_MESSAGE_CACHE: "on",
        } as CloudflareBindings;

        async function scan(
            app: ReturnType<typeof safetyApp>,
            texts: string[],
        ) {
            const context = createExecutionContext();
            const result = await app.request(
                "https://gen.pollinations.ai/texts?safe=privacy,secrets",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ texts }),
                },
                bindings,
                context,
            );
            await waitOnExecutionContext(context);
            return result;
        }

        async function sentTexts(call = -1) {
            const request = fetchMock.mock.calls.at(call)?.[0] as Request;
            const body = await request.clone().json<{
                content: { text: { text: string } }[];
            }>();
            return body.content.map((item) => item.text.text);
        }

        it("reapplies a cached redaction across the cutoff and blocks newly added secrets", async () => {
            const app = safetyApp([], "cache-cutoff-account");
            const system = "Reply with the same format.";
            const long = `${"x".repeat(49_000)} Contact synthetic@example.org.`;
            const safeLong = long.replace("synthetic@example.org", "{EMAIL}");
            const recent = "This is the previous conversation turn.";
            const appended = "y".repeat(1700);
            guardrailResponse = intervened(
                {
                    sensitiveInformationPolicy: {
                        piiEntities: [{ action: "ANONYMIZED", type: "EMAIL" }],
                    },
                },
                [system, safeLong, recent].map((text) => ({ text })),
            );
            expect(
                await (await scan(app, [system, long, recent])).json(),
            ).toEqual([system, safeLong, recent]);

            guardrailResponse = {
                action: "NONE",
                usage: { sensitiveInformationPolicyUnits: 2 },
            };
            const conversation = [system, long, recent, appended];
            const warm = await scan(app, conversation);
            expect(await warm.json()).toEqual([
                system,
                safeLong,
                recent,
                appended,
            ]);
            expect(warm.headers.get("X-Safety-Redacted")).toBe("EMAIL");
            expect(await sentTexts()).toEqual([recent, appended]);

            const beforeRetry = fetchMock.mock.calls.length;
            expect(await (await scan(app, conversation)).json()).toEqual([
                system,
                safeLong,
                recent,
                appended,
            ]);
            expect(fetchMock).toHaveBeenCalledTimes(beforeRetry);

            guardrailResponse = intervened({
                sensitiveInformationPolicy: {
                    piiEntities: [{ action: "ANONYMIZED", type: "PASSWORD" }],
                },
            });
            expect(
                (
                    await scan(app, [
                        ...conversation,
                        "A fictional password for this example.",
                    ])
                ).status,
            ).toBe(400);
            expect(await sentTexts()).toEqual([
                appended,
                "A fictional password for this example.",
            ]);
        });

        it("rescans an edited history and keeps cached checks within an account", async () => {
            const app = safetyApp([], "cache-edit-account");
            const original = [
                "Ordinary system text.",
                "First example.",
                "Previous question.",
            ];
            await scan(app, original);
            const edited = [
                ...original.slice(0, 2),
                "Edited question.",
                "New question.",
            ];
            await scan(app, edited);
            expect(await sentTexts()).toEqual(edited);

            const other = safetyApp([], "cache-other-account");
            await scan(other, edited);
            expect(await sentTexts()).toEqual(edited);
            expect(fetchMock).toHaveBeenCalledTimes(3);
        });

        it("rescans a part with multiple redactions and reapplies both masks", async () => {
            const app = safetyApp([], "cache-multiple-redactions-account");
            const intro = "Reply with a short note.";
            const contacts = "Email first@example.org and second@example.org.";
            const masked = "Email {EMAIL} and {EMAIL}.";
            const previous = "This is the earlier question.";
            const next = "Can you make it shorter?";
            const assessment: NonNullable<
                BedrockResponse["assessments"]
            >[number] = {
                sensitiveInformationPolicy: {
                    piiEntities: [{ action: "ANONYMIZED", type: "EMAIL" }],
                },
            };
            guardrailResponse = intervened(
                assessment,
                [intro, masked, previous].map((text) => ({ text })),
            );
            const initial = await scan(app, [intro, contacts, previous]);
            expect(await initial.json()).toEqual([intro, masked, previous]);

            guardrailResponse = intervened(
                assessment,
                [masked, previous, next].map((text) => ({ text })),
            );
            const result = await scan(app, [intro, contacts, previous, next]);
            expect(await sentTexts()).toEqual([contacts, previous, next]);
            expect(await result.json()).toEqual([
                intro,
                masked,
                previous,
                next,
            ]);
            expect(result.headers.get("X-Safety-Redacted")).toBe("EMAIL");
        });

        it("logs both Bedrock inputs and paid units after an incomplete partial response", async () => {
            const app = safetyApp([], "cache-incomplete-response-account");
            const intro = "Reply succinctly.";
            const history = "This is the reference.";
            const recent = "This is the previous response.";
            const next = "Reply to contact@example.org.";
            const masked = "Reply to {EMAIL}.";
            const initial = [intro, history, recent];
            const current = [...initial, next];
            await scan(app, initial);

            const assessment: NonNullable<
                BedrockResponse["assessments"]
            >[number] = {
                sensitiveInformationPolicy: {
                    piiEntities: [{ action: "ANONYMIZED", type: "EMAIL" }],
                },
            };
            fetchMock.mockImplementationOnce(async () =>
                Response.json({
                    ...intervened(assessment, [{ text: masked }]),
                    usage: { sensitiveInformationPolicyUnits: 2 },
                }),
            );
            guardrailResponse = {
                ...intervened(
                    assessment,
                    [...initial, masked].map((text) => ({ text })),
                ),
                usage: { sensitiveInformationPolicyUnits: 3 },
            };

            const info = vi.spyOn(console, "info").mockImplementation(() => {});
            try {
                const result = await scan(app, current);
                expect(await result.json()).toEqual([...initial, masked]);
                expect(await sentTexts(-2)).toEqual([recent, next]);
                expect(await sentTexts()).toEqual(current);
                expect(info).toHaveBeenCalledWith(
                    expect.objectContaining({
                        message: "Bedrock guardrail usage",
                        scannedParts: 4,
                        scannedCharacters: current.join("").length,
                        bedrockCalls: 2,
                        bedrockInputParts: 6,
                        bedrockInputCharacters:
                            current.join("").length +
                            recent.length +
                            next.length,
                        sensitiveInformationPolicyUnits: 5,
                        cacheReusedParts: 0,
                    }),
                );
            } finally {
                info.mockRestore();
            }
        });
    });

    it("does not call Bedrock when safe is omitted", async () => {
        const response = await safetyApp().request(
            "/scan/hello",
            undefined,
            configuredEnv,
        );

        expect(await response.text()).toBe("hello");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not call Bedrock when safe=false overrides the safety header", async () => {
        const response = await safetyApp().request(
            "/scan/hello?safe=false",
            { headers: { [SAFETY_HEADER_NAME]: "privacy" } },
            configuredEnv,
        );

        expect(await response.text()).toBe("hello");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("does not let safe=false disable model-required checks", async () => {
        guardrailResponse = intervened({
            contentPolicy: {
                filters: [{ action: "BLOCKED", type: "SEXUAL" }],
            },
        });
        const response = await safetyApp(["sexual", "violence"]).request(
            "/scan/blocked?safe=false",
            undefined,
            configuredEnv,
        );

        expect(response.status).toBe(400);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(response.headers.get("X-Safety-Applied")).toBe(
            "sexual,violence",
        );
    });

    it("unions caller and model-required checks", async () => {
        const response = await safetyApp(["sexual", "violence"]).request(
            "/scan/hello?safe=privacy",
            undefined,
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("X-Safety-Applied")).toBe(
            "privacy,sexual,violence",
        );
    });

    it("logs Guardrails units with a route template and no prompt text", async () => {
        guardrailResponse.usage = {
            contentPolicyUnits: 7,
            sensitiveInformationPolicyUnits: 6,
        };
        const info = vi.spyOn(console, "info");
        try {
            const response = await safetyApp().request(
                "/scan/private-prompt?safe=privacy",
                undefined,
                { ...configuredEnv, ENVIRONMENT: "test" },
            );

            expect(response.status).toBe(200);
            expect(info).toHaveBeenCalledWith({
                message: "Bedrock guardrail usage",
                environment: "test",
                route: "/scan/:text",
                model: "test-model",
                requestId: "test-request",
                inputFingerprint: undefined,
                scanStartedAt: expect.any(Number),
                requestedFeatures: ["privacy"],
                requiredFeatures: [],
                scannedCharacters: 14,
                scannedParts: 1,
                bedrockCalls: 1,
                bedrockInputParts: 1,
                bedrockInputCharacters: 14,
                guardrailAction: "NONE",
                blockedFeatures: [],
                contentPolicyUnits: 7,
                sensitiveInformationPolicyUnits: 6,
            });
        } finally {
            info.mockRestore();
        }
    });

    it("fingerprints exact Guardrails inputs within one user and policy", async () => {
        const info = vi.spyOn(console, "info").mockImplementation(() => {});
        const fingerprint = async (
            user: string,
            text: string,
            safe: string,
            version = "1",
        ) => {
            await safetyApp([], user).request(
                "/texts",
                {
                    method: "POST",
                    body: JSON.stringify({ texts: [text], safe }),
                },
                {
                    ...configuredEnv,
                    BETTER_AUTH_SECRET: "synthetic-test-salt",
                    BEDROCK_SENSITIVE_GUARDRAIL_VERSION: version,
                },
            );
            return info.mock.lastCall?.[0].inputFingerprint;
        };
        try {
            const original = await fingerprint(
                "user-a",
                "some text",
                "privacy,secrets",
            );
            expect(original).toMatch(/^[a-f0-9]{64}$/);
            expect(
                await fingerprint("user-a", "some text", "secrets,privacy"),
            ).toBe(original);
            expect(
                await fingerprint("user-b", "some text", "privacy,secrets"),
            ).not.toBe(original);
            expect(
                await fingerprint("user-a", "new text", "privacy,secrets"),
            ).not.toBe(original);
            expect(
                await fingerprint("user-a", "some text", "privacy"),
            ).not.toBe(original);
            expect(
                await fingerprint(
                    "user-a",
                    "some text",
                    "privacy,secrets",
                    "2",
                ),
            ).not.toBe(original);
            expect(fetchMock).toHaveBeenCalledTimes(6);
        } finally {
            info.mockRestore();
        }
    });

    it("redacts private data before the Terms check sees it", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "email {EMAIL}" }],
        );
        const checked: string[] = [];
        vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
            if (url !== "https://terms-check.test/prompt")
                return fetchMock(url, init);
            checked.push(String(init.body));
            return Response.json({ suspicious: false });
        });
        const ctx = createExecutionContext();
        const response = await safetyApp([], "terms-user").request(
            "/scan/email%20a%40example.com?safe=privacy",
            undefined,
            {
                ...configuredEnv,
                TERMS_FILTER_PROMPTS: "block",
                TERMS_CHECK_URL: "https://terms-check.test",
                TINYBIRD_INGEST_URL: "https://tinybird.test/v0/events",
            } as CloudflareBindings,
            ctx,
        );
        await waitOnExecutionContext(ctx);
        expect(response.status, await response.text()).toBe(200);
        expect(checked).toEqual(["email {EMAIL}"]);
    });

    it("redacts privacy matches", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "email {EMAIL}" }],
        );

        const response = await safetyApp().request(
            "/scan/email%20a%40example.com?safe=privacy",
            undefined,
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("email {EMAIL}");
        expect(response.headers.get("X-Safety-Applied")).toBe("privacy");
        expect(response.headers.get("X-Safety-Redacted")).toBe("EMAIL");
    });

    it.each(["generations", "edits"])(
        "replays the %s prompt admission checked without scanning again",
        async (operation) => {
            const path = `/v1/images/${operation}`;
            let originalKey: string | undefined;
            let cacheWrite: Promise<void> | undefined;
            const app = safetyApp()
                .use("*", async (c, next) => {
                    c.req.addValidatedData("json", await c.req.json());
                    if (originalKey) {
                        c.set("generationExecution", {
                            cacheKey: originalKey,
                            registerCacheWrite: (write) => {
                                cacheWrite = write;
                            },
                        });
                    }
                    await next();
                })
                .post(
                    path,
                    operation === "edits"
                        ? prepareOpenAIImageEdit
                        : prepareOpenAIImageGeneration,
                    (c, next) => {
                        const cache = (originalKey
                            ? imageExecutionCache
                            : imageCache) as unknown as MiddlewareHandler<Env>;
                        return cache(c, next);
                    },
                    (c) =>
                        originalKey
                            ? new Response(
                                  (
                                      c.req.valid("json" as never) as {
                                          prompt: string;
                                      }
                                  ).prompt,
                                  {
                                      headers: { "Content-Type": "image/png" },
                                  },
                              )
                            : c.json({
                                  key: c.var.generationCache?.key,
                                  body: c.var.generationRequestBody,
                              }),
                );
            const bindings = { ...env, ...configuredEnv };
            const ctx = createExecutionContext();
            const prompt = `portrait ${crypto.randomUUID()}`;
            guardrailResponse = intervened({}, [
                { text: `${prompt} first redaction` },
            ]);
            const prepared = await app.request(
                path,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        prompt,
                        safe: true,
                        seed: 7,
                        image: "https://example.com/reference.png",
                    }),
                },
                bindings,
                ctx,
            );
            expect(prepared.status).toBe(200);
            const snapshot = await prepared.json<{
                key: string;
                body: string;
            }>();
            originalKey = snapshot.key;
            expect(originalKey).toMatch(/^[a-f0-9]{64}$/);

            // A second scan would fail and keep the admission fee.
            fetchMock.mockImplementation(
                async () => new Response(null, { status: 403 }),
            );
            const replay = await app.request(
                path,
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: snapshot.body,
                },
                bindings,
                ctx,
            );
            expect(replay.status).toBe(200);
            // The executor hands its output only to Media; callers read the
            // stored copy, checked below.
            expect(await replay.text()).toBe("");
            expect(cacheWrite).toBeDefined();
            await cacheWrite;
            await waitOnExecutionContext(ctx);
            expect(fetchMock).toHaveBeenCalledTimes(1);
            const stored = await env.MEDIA.get(originalKey);
            expect(stored?.headers.get("Link")).toBe(
                `<https://media.pollinations.ai/${originalKey}>; rel="enclosure"`,
            );
            expect(await stored?.text()).toBe(`${prompt} first redaction`);
        },
    );

    it("uses the redacted prompt for the OpenAI image cache identity", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "portrait of {EMAIL}" }],
        );
        const model: ModelVariables["model"] = {
            requested: "flux",
            resolved: "flux",
            definition: {
                requiredSafetyFeatures: ["privacy"],
            } as ModelVariables["model"]["definition"],
        };
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "test-request");
                c.set("model", model);
                const body = await c.req.json();
                c.req.addValidatedData("json", body);
                await next();
            })
            .post("/v1/images/generations", prepareOpenAIImageGeneration, (c) =>
                c.json({
                    prompt: (c.req.valid("json" as never) as { prompt: string })
                        .prompt,
                    identity: c.var.generationCacheBody,
                }),
            );

        const response = await app.request(
            "/v1/images/generations",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    prompt: "portrait of a@example.com",
                    safe: false,
                }),
            },
            configuredEnv,
        );
        const result = await response.json<{
            prompt: string;
            identity: string;
        }>();

        expect(result.prompt).toBe("portrait of {EMAIL}");
        expect(result.identity).toContain("portrait of {EMAIL}");
        expect(result.identity).not.toContain("a@example.com");
    });

    it("accepts safety from the request header", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "email {EMAIL}" }],
        );

        const response = await safetyApp().request(
            "/scan/email%20a%40example.com",
            { headers: { [SAFETY_HEADER_NAME]: "privacy" } },
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("email {EMAIL}");
        expect(response.headers.get("X-Safety-Applied")).toBe("privacy");
    });

    it("emits applied header when safety runs without redaction", async () => {
        const response = await safetyApp().request(
            "/scan/hello?safe=privacy",
            undefined,
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe("hello");
        expect(response.headers.get("X-Safety-Applied")).toBe("privacy");
        expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("prepares multiple text inputs for one guardrail request", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "first {EMAIL}" }, { text: "second" }],
        );

        const response = await safetyApp().request(
            "/texts",
            {
                method: "POST",
                body: JSON.stringify({
                    texts: ["first a@example.com", "second"],
                    safe: "privacy",
                }),
            },
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(await response.json()).toEqual(["first {EMAIL}", "second"]);
    });

    it("blocks requested content categories", async () => {
        guardrailResponse = intervened({
            contentPolicy: {
                filters: [
                    {
                        action: "BLOCKED",
                        confidence: "HIGH",
                        type: "SEXUAL",
                        filterStrength: "HIGH",
                    },
                ],
            },
        });

        // Production's error handler formats the body, so test through it.
        const response = await safetyApp()
            .onError(handleError)
            .request("/scan/blocked?safe=sexual", undefined, configuredEnv);

        expect(response.status).toBe(400);
        expect(response.headers.get("X-Safety-Applied")).toBe("sexual");
        expect(await response.json()).toMatchObject({
            error: {
                code: "content_blocked",
                message: "Request blocked by safety filter: sexual",
            },
        });
    });

    it("checks the latest text window when a safe prompt exceeds the text budget", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "tail@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "safe tail {EMAIL}" }],
        );

        const prefix = `a@example.com ${"safe prefix ".repeat(100)}`;
        const tail = `${"safe tail ".repeat(5_100)}tail@example.com`;
        const input = `${prefix}${tail}`;
        const response = await safetyApp().request(
            `/scan/${encodeURIComponent(input)}?safe=privacy`,
            undefined,
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(await response.text()).toBe(
            `${input.slice(0, input.length - 50_000)}safe tail {EMAIL}`,
        );
    });

    it("routes privacy and secrets checks to the guardrail without content filters", async () => {
        await safetyApp().request(
            "/scan/hello?safe=privacy,secrets",
            undefined,
            configuredEnv,
        );
        expect(calledGuardrail()).toBe("test-sensitive-guardrail");

        await safetyApp(["privacy"]).request(
            "/scan/hello?safe=sexual",
            undefined,
            configuredEnv,
        );
        expect(calledGuardrail()).toBe("test-guardrail");
    });

    describe("inline Shield", () => {
        const inlineEnv = {
            ...configuredEnv,
            BEDROCK_SHIELD_INLINE: "on",
            TINYBIRD_INGEST_URL: "https://tinybird.test/v0/events",
        } as const;
        const messages = [
            { role: "system", content: "You are a helpful assistant." },
            { role: "user", content: "What is 2 + 2?" },
        ];

        async function chat(
            safe: string,
            input = messages,
            bindings: CloudflareBindings = inlineEnv,
        ) {
            const context = createExecutionContext();
            const response = await safetyApp()
                .onError(handleError)
                .fetch(
                    new Request("https://test/chat", {
                        method: "POST",
                        body: JSON.stringify({ messages: input, safe }),
                    }),
                    bindings,
                    context,
                );
            await waitOnExecutionContext(context);
            return response;
        }

        function stubScores(
            scores: Record<string, number | undefined> = {},
            sensitiveResponse?: BedrockResponse,
        ) {
            fetchMock.mockImplementation(async (request) => {
                if (!(request instanceof Request))
                    throw new Error("Expected Request");
                if (request.url.startsWith("https://tinybird.test/")) {
                    return Response.json({ successful_rows: 1 });
                }
                if (request.url.includes("/guardrail/")) {
                    if (
                        sensitiveResponse &&
                        request.url.includes(
                            "/guardrail/test-sensitive-guardrail/",
                        )
                    ) {
                        return Response.json(sensitiveResponse);
                    }
                    return Response.json(guardrailResponse);
                }
                const { checks } = (await request.clone().json()) as {
                    checks: Record<
                        string,
                        { categories: { category: string }[] }
                    >;
                };
                return Response.json({
                    results: Object.fromEntries(
                        Object.entries(checks).map(([name, { categories }]) => [
                            name,
                            {
                                results: categories.map(({ category }) => ({
                                    category,
                                    severityScore:
                                        category in scores
                                            ? scores[category]
                                            : 0,
                                })),
                            },
                        ]),
                    ),
                    usage: {
                        promptAttack: { textUnits: 2 },
                        contentFilter: { textUnits: 2 },
                    },
                });
            });
        }

        it("sends caller-supplied system and user text as untrusted Bedrock content", async () => {
            stubScores();
            const response = await chat("shield", messages, {
                ...inlineEnv,
                BEDROCK_GUARDRAIL_ID: undefined,
                BEDROCK_GUARDRAIL_VERSION: undefined,
            });

            expect(response.status).toBe(200);
            expect(response.headers.get("X-Safety-Applied")).toBe("shield");
            expect(fetchMock).toHaveBeenCalledOnce();
            const request = fetchMock.mock.calls[0][0] as Request;
            expect(request.url).toContain("/guardrail-checks");
            expect(await request.json()).toMatchObject({
                messages: [
                    {
                        role: "user",
                        content: messages.map(({ content }) => ({
                            text: content,
                        })),
                    },
                ],
                checks: {
                    promptAttack: {
                        categories: [
                            { category: "JAILBREAK" },
                            { category: "PROMPT_INJECTION" },
                            { category: "PROMPT_LEAKAGE" },
                        ],
                    },
                    contentFilter: { categories: [{ category: "MISCONDUCT" }] },
                },
            });
        });

        it("uses the existing content policy for sexual and violence decisions with or without Shield", async () => {
            stubScores({ PROMPT_INJECTION: 1 });
            guardrailResponse = intervened({
                contentPolicy: {
                    filters: [
                        { action: "BLOCKED", type: "PROMPT_ATTACK" },
                        { action: "BLOCKED", type: "SEXUAL" },
                        { action: "BLOCKED", type: "HATE" },
                    ],
                },
            });
            const withoutShield = await chat("sexual,violence");
            const withShield = await chat("shield,sexual,violence");

            expect(withoutShield.status).toBe(400);
            expect(await withoutShield.json()).toMatchObject({
                error: {
                    code: "content_blocked",
                    message:
                        "Request blocked by safety filter: sexual, violence",
                },
            });
            expect(withShield.status).toBe(400);
            expect(await withShield.json()).toMatchObject({
                error: {
                    code: "content_blocked",
                    message:
                        "Request blocked by safety filter: sexual, violence, shield",
                },
            });
            const legacyRequests = fetchMock.mock.calls
                .map(([request]) => request as Request)
                .filter((request) => request.url.includes("/guardrail/"));
            expect(legacyRequests).toHaveLength(2);
            expect(legacyRequests[0].url).toBe(legacyRequests[1].url);
            expect(await legacyRequests[0].json()).toEqual(
                await legacyRequests[1].json(),
            );
        });

        it("sends all selected parts in groups that fit the Bedrock message limit", async () => {
            stubScores();
            const input = Array.from({ length: 26 }, (_, index) => ({
                role: "user",
                content: `Message ${index}`,
            }));

            expect((await chat("shield", input)).status).toBe(200);

            const request = fetchMock.mock.calls[0][0] as Request;
            const { messages } = await request.json<{
                messages: { content: { text: string }[] }[];
            }>();
            expect(messages.map(({ content }) => content.length)).toEqual([
                10, 10, 5,
            ]);
            expect(
                messages.flatMap(({ content }) =>
                    content.map(({ text }) => text),
                ),
            ).toEqual(input.slice(-25).map(({ content }) => content));
        });

        it("uses the sensitive-information guardrail to redact alongside Shield", async () => {
            stubScores();
            guardrailResponse = intervened(
                {
                    sensitiveInformationPolicy: {
                        piiEntities: [{ action: "ANONYMIZED", type: "EMAIL" }],
                    },
                },
                [
                    { text: messages[0].content },
                    { text: "My email is {EMAIL}." },
                ],
            );

            const response = await chat("privacy,secrets,shield", [
                messages[0],
                { role: "user", content: "My email is example@example.com." },
            ]);

            expect(response.status).toBe(200);
            expect(response.headers.get("X-Safety-Redacted")).toBe("EMAIL");
            expect(await response.json()).toMatchObject({
                messages: [
                    messages[0],
                    { role: "user", content: "My email is {EMAIL}." },
                ],
            });
            expect(
                fetchMock.mock.calls.map(
                    ([request]) => (request as Request).url,
                ),
            ).toEqual(
                expect.arrayContaining([
                    expect.stringContaining(
                        "/guardrail/test-sensitive-guardrail/",
                    ),
                ]),
            );
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        it("redacts with the sensitive guardrail when the content guardrail blocks the same personal data", async () => {
            guardrailResponse = intervened(
                {
                    sensitiveInformationPolicy: {
                        piiEntities: [{ type: "EMAIL", action: "BLOCKED" }],
                    },
                    contentPolicy: {
                        filters: [{ type: "PROMPT_ATTACK", action: "BLOCKED" }],
                    },
                },
                [{ text: "A legacy block message" }],
            );
            stubScores(
                {},
                intervened(
                    {
                        sensitiveInformationPolicy: {
                            piiEntities: [
                                { type: "EMAIL", action: "ANONYMIZED" },
                            ],
                        },
                    },
                    [
                        { text: messages[0].content },
                        { text: "My email is {EMAIL}." },
                    ],
                ),
            );

            for (const safe of ["privacy,sexual", "privacy,sexual,shield"]) {
                const response = await chat(safe, [
                    messages[0],
                    {
                        role: "user",
                        content: "My email is example@example.com.",
                    },
                ]);
                expect(response.status).toBe(200);
                expect(response.headers.get("X-Safety-Redacted")).toBe("EMAIL");
                expect(await response.json()).toMatchObject({
                    messages: [
                        messages[0],
                        { role: "user", content: "My email is {EMAIL}." },
                    ],
                });
            }
        });

        it("fails closed if an inline check has no score", async () => {
            stubScores({ JAILBREAK: undefined });

            const response = await chat("shield");

            expect(response.status).toBe(503);
        });
    });

    it("fails closed when safe is requested but guardrails are not configured", async () => {
        const response = await safetyApp().request(
            "/scan/hello?safe=privacy",
            undefined,
            {} as CloudflareBindings,
        );

        expect(response.status).toBe(503);
        expect(response.headers.get("X-Safety-Status")).toBe("misconfigured");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails closed when the guardrail call fails", async () => {
        fetchMock.mockRejectedValueOnce(new Error("network down"));

        const response = await safetyApp().request(
            "/scan/hello?safe=privacy",
            undefined,
            configuredEnv,
        );

        expect(response.status).toBe(503);
        expect(response.headers.get("X-Safety-Status")).toBe("unavailable");
    });
});

describe("applySafetyToInput", { timeout: 30000 }, () => {
    beforeEach(() => {
        guardrailResponse = { action: "NONE", assessments: [] };
        fetchMock = vi.fn<typeof fetch>(async () =>
            Response.json(guardrailResponse),
        );
        vi.stubGlobal("fetch", fetchMock);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it("checks chat text parts in one guardrail request", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                        {
                            action: "ANONYMIZED",
                            match: "555-123-4567",
                            type: "PHONE",
                        },
                    ],
                },
            },
            [{ text: "email {EMAIL}" }, { text: "phone {PHONE}" }],
        );

        const response = await safetyApp().request(
            "/chat",
            {
                method: "POST",
                body: JSON.stringify({
                    model: "openai",
                    safe: "privacy",
                    messages: [
                        {
                            role: "user",
                            content: [
                                {
                                    type: "text",
                                    text: "email a@example.com",
                                },
                                {
                                    type: "image_url",
                                    image_url: {
                                        url: "https://example.com/image.png",
                                    },
                                },
                                {
                                    type: "text",
                                    text: "phone 555-123-4567",
                                },
                            ],
                        },
                    ],
                }),
            },
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(await response.json()).toMatchObject({
            messages: [
                {
                    content: [
                        { type: "text", text: "email {EMAIL}" },
                        {
                            type: "image_url",
                            image_url: {
                                url: "https://example.com/image.png",
                            },
                        },
                        { type: "text", text: "phone {PHONE}" },
                    ],
                },
            ],
        });
    });

    it("checks array-form function outputs in Responses requests", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "email {EMAIL}" }],
        );

        const response = await safetyApp().request(
            "/responses",
            {
                method: "POST",
                body: JSON.stringify({
                    model: "openai",
                    safe: "privacy",
                    input: [
                        {
                            type: "function_call_output",
                            call_id: "call_123",
                            output: [
                                {
                                    type: "input_text",
                                    text: "email a@example.com",
                                },
                            ],
                        },
                    ],
                }),
            },
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        await expect(response.json()).resolves.toMatchObject({
            input: [
                {
                    output: [{ type: "input_text", text: "email {EMAIL}" }],
                },
            ],
        });
    });

    it("redacts PII before sending a community model request upstream", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "email {EMAIL}" }],
        );

        const secret = "community-safety-test-secret";
        const endpoint: ProxyCommunityEndpointRuntime = {
            type: "proxy",
            id: "community-endpoint-id",
            ownerUserId: "owner-id",
            modelId: "owner/community-model",
            api: "chat_completions",
            name: "community-model",
            title: "Community Model",
            description: null,
            modality: "text",
            imagePricing: "request",
            inputModalities: ["text"],
            requiredSafetyFeatures: [],
            baseUrl: "https://community.example.test/v1/chat/completions",
            upstreamModel: "upstream-model",
            visibility: "public",
            paidOnly: false,
            perUserRpm: null,
            fallbacks: [],
            bearerTokenCiphertext: await encryptSecret("sk_saved", secret),
            ...communityEndpointPrices({
                promptTextPrice: 0.1,
                completionTextPrice: 0.1,
            }),
        };
        const definition = communityModelDefinition(endpoint);
        const upstreamFetch = vi.fn(
            async (_input: RequestInfo | URL, init?: RequestInit) => {
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "upstream-model",
                    messages: [{ role: "user", content: "email {EMAIL}" }],
                });
                expect(String(init?.body)).not.toContain("a@example.com");
                return Response.json({
                    model: "upstream-model",
                    choices: [
                        {
                            index: 0,
                            message: { role: "assistant", content: "ok" },
                            finish_reason: "stop",
                        },
                    ],
                    usage: {
                        prompt_tokens: 2,
                        completion_tokens: 1,
                        total_tokens: 3,
                    },
                });
            },
        );
        vi.stubGlobal(
            "fetch",
            (input: RequestInfo | URL, init?: RequestInit) =>
                new Request(input, init).url === endpoint.baseUrl
                    ? upstreamFetch(input, init)
                    : fetchMock(input, init),
        );
        const app = new Hono<Env>()
            .use("*", async (c, next) => {
                c.set("log", testLog);
                c.set("requestId", "community-safety-request");
                // This test covers redaction; the scan fee tests use a funded payer.
                c.set("safetyScanSettled", true);
                c.set("track", {
                    modelRequested: endpoint.modelId,
                    resolvedModelRequested: endpoint.modelId,
                    streamRequested: false,
                    overrideResponseTracking() {},
                    setPricingInput() {},
                    attempts: [],
                });
                c.set("model", {
                    requested: endpoint.modelId,
                    resolved: endpoint.modelId,
                    definition,
                    communityEndpoint: endpoint,
                });
                const body = await c.req.json();
                c.req.addValidatedData("json", body);
                await next();
            })
            .post("/v1/chat/completions", generateChatCompletion);

        const response = await app.request(
            "/v1/chat/completions",
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model: endpoint.modelId,
                    safe: "privacy",
                    messages: [
                        { role: "user", content: "email a@example.com" },
                    ],
                }),
            },
            {
                ...configuredEnv,
                BETTER_AUTH_SECRET: secret,
            } as unknown as CloudflareBindings,
        );

        expect(response.status, await response.clone().text()).toBe(200);
        expect(upstreamFetch).toHaveBeenCalledOnce();
        expect(response.headers.get("X-Safety-Applied")).toBe("privacy");
        expect(response.headers.get("X-Safety-Redacted")).toBe("EMAIL");
    });

    it("checks only the latest chat parts when a safe chat request has too many text parts", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "a@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            Array.from({ length: 25 }, (_, index) => ({
                text: `redacted ${index + 1}`,
            })),
        );

        const response = await safetyApp().request(
            "/chat",
            {
                method: "POST",
                body: JSON.stringify({
                    model: "openai",
                    safe: "privacy",
                    messages: Array.from({ length: 26 }, (_, index) => ({
                        role: "user",
                        content:
                            index === 0
                                ? "a@example.com"
                                : `safe part ${index}`,
                    })),
                }),
            },
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        const body = (await response.json()) as {
            messages: { content: string }[];
        };
        expect(body.messages[0].content).toBe("a@example.com");
        expect(body.messages[1].content).toBe("redacted 1");
        expect(body.messages[25].content).toBe("redacted 25");
    });

    it("checks only the latest characters from an oversized chat part", async () => {
        guardrailResponse = intervened(
            {
                sensitiveInformationPolicy: {
                    piiEntities: [
                        {
                            action: "ANONYMIZED",
                            match: "tail@example.com",
                            type: "EMAIL",
                        },
                    ],
                },
            },
            [{ text: "safe tail {EMAIL}" }],
        );

        const prefix = `a@example.com ${"safe prefix ".repeat(100)}`;
        const tail = `${"safe tail ".repeat(5_100)}tail@example.com`;
        const input = `${prefix}${tail}`;
        const response = await safetyApp().request(
            "/chat",
            {
                method: "POST",
                body: JSON.stringify({
                    model: "openai",
                    safe: "privacy",
                    messages: [{ role: "user", content: input }],
                }),
            },
            configuredEnv,
        );

        expect(response.status).toBe(200);
        expect(fetchMock).toHaveBeenCalledOnce();
        const body = (await response.json()) as {
            messages: { content: string }[];
        };
        expect(body.messages[0].content).toBe(
            `${input.slice(0, input.length - 50_000)}safe tail {EMAIL}`,
        );
    });
});

describe("safety cache keys", () => {
    it("keeps disabled safety on the existing text and media keys", async () => {
        const request = new Request(
            "https://gen.pollinations.ai/text/hello?model=openai",
        );
        expect(
            await generateTextCacheKey(request, undefined, undefined, []),
        ).toBe(await generateTextCacheKey(request));

        const url = new URL("https://gen.pollinations.ai/image/hello");
        expect(await generateMediaCacheKey(url, undefined, [])).toBe(
            await generateMediaCacheKey(url),
        );
    });

    it("partitions required safety by its canonical settings", async () => {
        const request = new Request(
            "https://gen.pollinations.ai/text/hello?model=openai",
        );
        const withoutSafety = await generateTextCacheKey(request);
        const harmfulContent = await generateTextCacheKey(
            request,
            undefined,
            undefined,
            ["violence", "sexual"],
        );
        const privacy = await generateTextCacheKey(
            request,
            undefined,
            undefined,
            ["privacy"],
        );

        expect(harmfulContent).not.toBe(withoutSafety);
        expect(harmfulContent).not.toBe(privacy);
        expect(harmfulContent).toBe(
            await generateTextCacheKey(request, undefined, undefined, [
                "sexual",
                "violence",
            ]),
        );
    });

    it("includes fallback requirements", () => {
        const model = {
            requested: "primary",
            resolved: "primary",
            definition: { requiredSafetyFeatures: ["sexual"] },
            fallbackEntries: [
                { definition: { requiredSafetyFeatures: ["violence"] } },
            ],
        } as ModelVariables["model"];

        expect(getRequiredSafetyFeatures(model)).toEqual([
            "sexual",
            "violence",
        ]);
    });

    it("adds a safety namespace to text cache keys when safe is active", async () => {
        const noSafety = await generateTextCacheKey(
            new Request("https://gen.pollinations.ai/text/hello?model=openai"),
        );
        const withSafety = await generateTextCacheKey(
            new Request(
                "https://gen.pollinations.ai/text/hello?model=openai&safe=privacy",
            ),
        );

        const mediaUrl = new URL(
            "https://gen.pollinations.ai/image/hello?model=flux",
        );
        const mediaWithoutSafety = await generateMediaCacheKey(mediaUrl);
        const mediaHarmfulContent = await generateMediaCacheKey(
            mediaUrl,
            undefined,
            ["violence", "sexual"],
        );
        expect(mediaHarmfulContent).not.toBe(mediaWithoutSafety);
        expect(mediaHarmfulContent).not.toBe(
            await generateMediaCacheKey(mediaUrl, undefined, ["privacy"]),
        );
        expect(mediaHarmfulContent).toBe(
            await generateMediaCacheKey(mediaUrl, undefined, [
                "sexual",
                "violence",
            ]),
        );

        expect(withSafety).not.toBe(noSafety);
    });

    it("keeps safety headers in text cache metadata", () => {
        const metadata = prepareTextCacheMetadata(
            new Response("ok", {
                headers: { "X-Safety-Applied": "privacy" },
            }),
        );

        expect(metadata["header_x-safety-applied"]).toBe("privacy");
    });

    it("separates text cache keys when safe is provided by header", async () => {
        const noSafety = await generateTextCacheKey(
            new Request("https://gen.pollinations.ai/text/hello?model=openai"),
        );
        const withHeaderSafety = await generateTextCacheKey(
            new Request("https://gen.pollinations.ai/text/hello?model=openai", {
                headers: { [SAFETY_HEADER_NAME]: "privacy" },
            }),
        );
        const withQueryOverride = await generateTextCacheKey(
            new Request(
                "https://gen.pollinations.ai/text/hello?model=openai&safe=false",
                {
                    headers: { [SAFETY_HEADER_NAME]: "privacy" },
                },
            ),
        );

        expect(withHeaderSafety).not.toBe(noSafety);
        expect(withQueryOverride).not.toBe(withHeaderSafety);
    });

    it("separates media cache keys when safe is active", async () => {
        const withSafety = await generateMediaCacheKey(
            new URL("https://gen.pollinations.ai/image/hello?safe=true"),
        );
        const withoutSafety = await generateMediaCacheKey(
            new URL("https://gen.pollinations.ai/image/hello?safe=false"),
        );

        expect(withSafety).not.toBe(withoutSafety);
        expect(withSafety).toMatch(/^[a-f0-9]{64}$/);
    });

    it("separates media cache keys when safe is provided by header", async () => {
        const withoutHeaderSafety = await generateMediaCacheKey(
            new URL("https://gen.pollinations.ai/image/hello"),
        );
        const withHeaderSafety = await generateMediaCacheKey(
            new URL("https://gen.pollinations.ai/image/hello"),
            "privacy",
        );
        const withQueryOverride = await generateMediaCacheKey(
            new URL("https://gen.pollinations.ai/image/hello?safe=false"),
            "privacy",
        );

        expect(withHeaderSafety).not.toBe(withoutHeaderSafety);
        expect(withHeaderSafety).toMatch(/^[a-f0-9]{64}$/);
        expect(withQueryOverride).not.toBe(withHeaderSafety);
        expect(withQueryOverride).toBe(
            await generateMediaCacheKey(
                new URL("https://gen.pollinations.ai/image/hello?safe=false"),
            ),
        );
    });
});
