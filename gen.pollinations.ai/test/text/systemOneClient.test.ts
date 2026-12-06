import { afterEach, describe, expect, it, vi } from "vitest";
import { findModelByName } from "../../src/text/availableModels.js";
import { requireChatStreamUsage } from "../../src/text/chat/usage.js";
import { generateTextPortkey } from "../../src/text/generateTextPortkey.js";
import {
    callSystemOne,
    requestDecision,
} from "../../src/text/systemOneClient.js";

const modelConfig = {
    authKey: "test-key",
    directEndpoint: "https://openrouter.ai/api/alpha/decisions",
    model: "typesafe/jev-1.14",
};

// Native TypeSafe shapes: instructions and rubric entries may be strings,
// objects, or arrays; the adapter must forward them untouched.
const nativeState = {
    ticket: { subject: "Duplicate charge", messages: ["Charged twice."] },
};
const nativeQuestions = {
    department: {
        type: "choice",
        instructions: "Which team should handle this?",
        criteria: {
            billing: "Payment issues",
            technical: "Product failures",
        },
    },
    frustration: {
        type: "score",
        instructions: { question: "How frustrated?", scale: "Calm to angry" },
        criteria: [
            "Calm",
            { level: "Frustrated", example: "Repeated contact" },
            "Very angry",
        ],
    },
    is_urgent: {
        type: "noul",
        instructions: "Does this convey urgency?",
        criteria: {
            true: "Explicitly time-sensitive",
            false: "No urgency expressed",
        },
    },
};
const nativeContent = JSON.stringify({
    state: nativeState,
    questions: nativeQuestions,
});

const answers = {
    department: {
        type: "choice",
        choice: "technical",
        confidence: 0.85,
        probabilities: { billing: 0.08, technical: 0.92 },
    },
    frustration: {
        type: "score",
        score: 1.6,
        legend: { "0": "Calm", "1": "Frustrated", "2": "Very angry" },
        confidence: 0.78,
        probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 },
    },
    is_urgent: { type: "noul", noul: 0.98 },
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe("System One adapter", () => {
    it("rejects nested image parts before calling Microsoft Decision 1.1", async () => {
        await expect(
            requestDecision(
                {
                    state: {
                        listing: [
                            {
                                type: "image_url",
                                image_url: {
                                    url: "data:image/png;base64,AA==",
                                },
                            },
                        ],
                    },
                    questions: nativeQuestions,
                },
                { requestedModel: "microsoft/microsoft-decision-1.1:vercel" },
            ),
        ).rejects.toMatchObject({
            status: 400,
            message: "Microsoft-Decision-1.1 supports text only.",
        });
    });

    it("forwards respan/span-01-lite's provider pin on the native wire", async () => {
        const config = findModelByName("respan/span-01-lite")?.config();
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (_input, init) => {
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    provider: {
                        "only": ["respan"],
                        "ignore": ["cloudflare"],
                        "allow_fallbacks": false,
                    },
                    model: "respan/span-01-lite",
                });
                return Response.json({
                    model: "respan/span-01-lite",
                    answers,
                    usage: { input_tokens: 44, output_tokens: 1 },
                });
            });
        await callSystemOne(
            [
                {
                    role: "user",
                    content: JSON.stringify({
                        state: nativeState,
                        questions: {
                            urgent: {
                                type: "noul",
                                instructions: "Is this urgent?",
                            },
                        },
                    }),
                },
            ],
            {
                modelConfig: { ...config, authKey: "test-key" },
                provider: { only: ["cloudflare"] },
            },
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["typesafe/jev-1.14", "typesafe/jev-1.14:openrouter:typesafe"])(
        "forwards Jev route pins without changing native question shapes: %s",
        async (model) => {
            const config: Record<string, unknown> = {
                ...findModelByName(model)?.config(),
                authKey: "test-key",
            };
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockImplementationOnce(async (input, init) => {
                    expect(String(input)).toBe(config.directEndpoint);
                    expect(JSON.parse(String(init?.body))).toEqual({
                        ...(config.defaultOptions as Record<string, unknown>),
                        model: config.model,
                        state: nativeState,
                        questions: nativeQuestions,
                    });
                    return Response.json({
                        model: config.model,
                        answers,
                        usage: { input_tokens: 430, output_tokens: 62 },
                    });
                });
            const result = await callSystemOne(
                [{ role: "user", content: nativeContent }],
                { modelConfig: config },
            );
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(
                JSON.parse(String(result.choices?.[0]?.message?.content)),
            ).toEqual(answers);
            expect(result.usage).toMatchObject({
                prompt_tokens: 430,
                completion_tokens: 62,
            });
        },
    );

    it.each([
        "perplexity/pplx-decider-v1.2",
        "perplexity/pplx-decider-v1.2:perplexity",
    ])("uses the native PPLX route config for %s", async (model) => {
        const config = findModelByName(model)?.config();
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (url, init) => {
                expect(String(url)).toBe(config?.directEndpoint);
                expect(JSON.parse(String(init?.body))).toEqual({
                    ...(config?.defaultOptions as Record<string, unknown>),
                    state: nativeState,
                    questions: nativeQuestions,
                    model: config?.model,
                });
                return Response.json({
                    model: config?.model,
                    answers,
                    usage: { input_tokens: 95, output_tokens: 3 },
                });
            });
        await callSystemOne([{ role: "user", content: nativeContent }], {
            modelConfig: { ...config, authKey: "test-key" },
            providerOptions: { gateway: { only: ["cloudflare"] } },
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("rejects D3 question counts above its local limit before calling upstream", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            callSystemOne(
                [
                    {
                        role: "user",
                        content: JSON.stringify({
                            state: "Invoice overdue",
                            questions: Object.fromEntries(
                                Array.from({ length: 65 }, (_, index) => [
                                    `question_${index}`,
                                    {
                                        type: "noul",
                                        instructions: "Is it overdue?",
                                    },
                                ]),
                            ),
                        }),
                    },
                ],
                {
                    modelConfig: {
                        authKey: "d3-test-key",
                        model: "vllm-sr/d3",
                        directEndpoint:
                            "https://decision.vllm-sr.ai/v1/systemone",
                        decisionsProtocol: "vllm-sr",
                    },
                },
            ),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });
    it("rejects D3 questions without instructions before calling upstream", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            callSystemOne(
                [
                    {
                        role: "user",
                        content: JSON.stringify({
                            state: "Invoice overdue",
                            questions: { overdue: { type: "noul" } },
                        }),
                    },
                ],
                {
                    modelConfig: {
                        authKey: "d3-test-key",
                        model: "vllm-sr/d3",
                        directEndpoint:
                            "https://decision.vllm-sr.ai/v1/systemone",
                        decisionsProtocol: "vllm-sr",
                    },
                },
            ),
        ).rejects.toMatchObject({ status: 400 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });
    it.each([false, true])(
        "normalizes structured D3 input and restores the score legend (stream=%s)",
        async (stream) => {
            const questions = {
                ...nativeQuestions,
                department: {
                    ...nativeQuestions.department,
                    criteria: {
                        billing: { issue: "Payment" },
                        technical: null,
                    },
                },
                is_urgent: {
                    ...nativeQuestions.is_urgent,
                    criteria: {
                        true: ["Time-sensitive"],
                        false: { urgent: false },
                    },
                },
            };
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockImplementationOnce(async (input, init) => {
                    expect(String(input)).toBe(
                        "https://decision.vllm-sr.ai/v1/systemone",
                    );
                    expect(
                        new Headers(init?.headers).get("authorization"),
                    ).toBe("Bearer d3-test-key");
                    expect(JSON.parse(String(init?.body))).toEqual({
                        model: "vllm-sr/d3",
                        state: JSON.stringify(nativeState),
                        questions: {
                            department: {
                                ...questions.department,
                                criteria: {
                                    billing: '{"issue":"Payment"}',
                                    technical: null,
                                },
                            },
                            frustration: {
                                ...questions.frustration,
                                instructions: JSON.stringify(
                                    questions.frustration.instructions,
                                ),
                                criteria: [
                                    "Calm",
                                    JSON.stringify(
                                        questions.frustration.criteria[1],
                                    ),
                                    "Very angry",
                                ],
                            },
                            is_urgent: {
                                ...questions.is_urgent,
                                criteria: {
                                    true: '["Time-sensitive"]',
                                    false: '{"urgent":false}',
                                },
                            },
                        },
                    });
                    return Response.json({
                        answers,
                        usage: { input_tokens: 312, output_tokens: 0 },
                    });
                });
            const result = await generateTextPortkey(
                [
                    {
                        role: "user",
                        content: JSON.stringify({
                            state: nativeState,
                            questions,
                        }),
                    },
                ],
                {
                    model: "vllm-sr/d3",
                    stream,
                    modelConfig: {
                        authKey: "d3-test-key",
                        model: "vllm-sr/d3",
                        directEndpoint:
                            "https://decision.vllm-sr.ai/v1/systemone",
                        decisionsProtocol: "vllm-sr",
                    },
                },
                vi.fn(),
            );
            const expected = {
                ...answers,
                frustration: {
                    ...answers.frustration,
                    legend: Object.fromEntries(
                        questions.frustration.criteria.map(
                            (criterion, index) => [index, criterion],
                        ),
                    ),
                },
            };
            expect(
                JSON.parse(String(result.choices?.[0]?.message?.content)),
            ).toEqual(expected);
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            if (stream) {
                if (!result.responseStream) throw new Error("Missing stream");
                const events = (
                    await new Response(
                        requireChatStreamUsage(result.responseStream),
                    ).text()
                )
                    .split("\n\n")
                    .filter(Boolean)
                    .map((event) => event.replace(/^data: /, ""));
                expect(
                    JSON.parse(JSON.parse(events[0]).choices[0].delta.content),
                ).toEqual(expected);
                expect(JSON.parse(events.at(-2) as string).usage).toEqual({
                    prompt_tokens: 312,
                    completion_tokens: 0,
                    total_tokens: 312,
                });
                expect(events.at(-1)).toBe("[DONE]");
            }
        },
    );
    it.each(["typesafe/jev-1.14", "typesafe/jev-1.13", "typesafe/jev", "jev"])(
        "resolves %s to the versioned canonical model",
        (name) => {
            expect(findModelByName(name)?.name).toBe("typesafe/jev-1.14");
        },
    );

    it("resolves Kev 4B only by its OpenRouter id", () => {
        expect(findModelByName("jaredpalmer/kev-4b")?.name).toBe(
            "jaredpalmer/kev-4b",
        );
        expect(findModelByName("kev")).toBeNull();
    });

    it("routes respan/span-01-lite to the decisions endpoint with its own id", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (_input, init) => {
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "respan/span-01-lite",
                });
                return Response.json({
                    model: "respan/span-01-lite-20260925",
                    answers,
                    usage: { input_tokens: 27, output_tokens: 0 },
                });
            });
        await generateTextPortkey(
            [{ role: "user", content: nativeContent }],
            {
                model: "respan/span-01-lite",
                modelConfig: { ...modelConfig, model: "respan/span-01-lite" },
            },
            vi.fn(),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("routes Liquid d1.2 through Vercel SystemOne", async () => {
        const config = findModelByName("liquid/d1.2")?.config();
        expect(config).toMatchObject({
            provider: "openai",
            directEndpoint:
                "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
            model: "liquid/d1.2",
        });
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (url, init) => {
                expect(String(url)).toBe(
                    "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
                );
                expect(new Headers(init?.headers).get("authorization")).toBe(
                    "Bearer test-key",
                );
                expect(JSON.parse(String(init?.body))).toEqual({
                    model: "liquid/d1.2",
                    providerOptions: { gateway: { only: ["liquid"] } },
                    state: nativeState,
                    questions: nativeQuestions,
                });
                return Response.json({
                    model: "liquid/d1.2",
                    answers,
                    usage: { input_tokens: 95, output_tokens: 0 },
                });
            });
        const result = await callSystemOne(
            [{ role: "user", content: nativeContent }],
            { modelConfig: { ...config, authKey: "test-key" } },
        );
        expect(result.usage).toMatchObject({
            prompt_tokens: 95,
            completion_tokens: 0,
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("routes liquid/d1 to the decisions endpoint with its own id", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (_input, init) => {
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "liquid/d1",
                });
                return Response.json({
                    model: "liquid/d1-20260930",
                    answers,
                    usage: { input_tokens: 38, output_tokens: 0 },
                });
            });
        await generateTextPortkey(
            [{ role: "user", content: nativeContent }],
            {
                model: "liquid/d1",
                modelConfig: { ...modelConfig, model: "liquid/d1" },
            },
            vi.fn(),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
        "preserves native decisions through the Vercel D1 route (stream=%s)",
        async (stream) => {
            vi.spyOn(globalThis, "fetch").mockImplementationOnce(
                async (input, init) => {
                    expect(String(input)).toBe(
                        "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
                    );
                    expect(JSON.parse(String(init?.body))).toEqual({
                        model: "liquid/d1",
                        state: nativeState,
                        questions: nativeQuestions,
                    });
                    return Response.json({
                        model: "liquid/d1",
                        answers,
                        usage: { input_tokens: 312, output_tokens: 0 },
                    });
                },
            );
            const result = await generateTextPortkey(
                [{ role: "user", content: nativeContent }],
                {
                    model: "liquid/d1",
                    stream,
                    modelConfig: {
                        ...modelConfig,
                        model: "liquid/d1",
                        directEndpoint:
                            "https://ai-gateway.vercel.sh/typesafe/v1/systemone",
                    },
                },
                vi.fn(),
            );
            expect(
                JSON.parse(String(result.choices?.[0]?.message?.content)),
            ).toEqual(answers);
            expect(result.usage).toEqual({
                prompt_tokens: 312,
                completion_tokens: 0,
                total_tokens: 312,
            });
            if (stream) {
                if (!result.responseStream) throw new Error("Missing stream");
                const body = await new Response(
                    requireChatStreamUsage(result.responseStream),
                ).text();
                expect(body).toContain('"prompt_tokens":312');
                expect(body).toContain("data: [DONE]");
            }
        },
    );

    it("routes openai/gpt-6-luna-decisions:openrouter to the decisions endpoint with its own id", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (input, init) => {
                expect(String(input)).toBe(
                    "https://openrouter.ai/api/alpha/decisions",
                );
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "openai/gpt-6-luna-decisions",
                    provider: {
                        only: ["openai"],
                        ignore: ["cloudflare"],
                        allow_fallbacks: false,
                    },
                });
                return Response.json({
                    model: "openai/gpt-6-luna-decisions-20261006",
                    answers,
                    usage: { input_tokens: 61, output_tokens: 0 },
                });
            });
        await generateTextPortkey(
            [{ role: "user", content: nativeContent }],
            {
                model: "openai/gpt-6-luna-decisions:openrouter",
                modelConfig: {
                    ...findModelByName(
                        "openai/gpt-6-luna-decisions:openrouter",
                    )?.config(),
                    authKey: "test-key",
                },
            },
            vi.fn(),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each([false, true])(
        "translates Foundry decisions without losing confidence or legends (stream=%s)",
        async (stream) => {
            vi.spyOn(globalThis, "fetch").mockImplementationOnce(
                async (input, init) => {
                    expect(String(input)).toBe(
                        "https://myceli-prod-eastus.openai.azure.com/openai/v1/decisions",
                    );
                    expect(new Headers(init?.headers).get("api-key")).toBe(
                        "test-key",
                    );
                    const request = JSON.parse(String(init?.body));
                    expect(request.model).toBe("gpt-6-luna");
                    expect(request.input).toBe(JSON.stringify(nativeState));
                    expect(request.questions).toEqual([
                        {
                            name: "department",
                            type: "choice",
                            instructions:
                                nativeQuestions.department.instructions,
                            choices: [
                                {
                                    value: "billing",
                                    description: "Payment issues",
                                },
                                {
                                    value: "technical",
                                    description: "Product failures",
                                },
                            ],
                        },
                        {
                            name: "frustration",
                            type: "score",
                            instructions: JSON.stringify(
                                nativeQuestions.frustration.instructions,
                            ),
                            levels: nativeQuestions.frustration.criteria.map(
                                (criterion, index) => ({
                                    label: String(index),
                                    description:
                                        typeof criterion === "string"
                                            ? criterion
                                            : JSON.stringify(criterion),
                                }),
                            ),
                        },
                        {
                            name: "is_urgent",
                            type: "predicate",
                            instructions: `${nativeQuestions.is_urgent.instructions}\n${JSON.stringify(nativeQuestions.is_urgent.criteria)}`,
                        },
                    ]);
                    return Response.json({
                        model: "gpt-6-luna",
                        answers: [
                            {
                                name: "department",
                                type: "choice",
                                choice: "technical",
                                confidence: 0.85,
                                probabilities: [
                                    { value: "billing", probability: 0.08 },
                                    { value: "technical", probability: 0.92 },
                                ],
                            },
                            {
                                name: "frustration",
                                type: "score",
                                score: 1.6,
                                confidence: 0.78,
                                probabilities: [
                                    { value: 0, label: "0", probability: 0.1 },
                                    { value: 1, label: "1", probability: 0.2 },
                                    { value: 2, label: "2", probability: 0.7 },
                                ],
                            },
                            {
                                name: "is_urgent",
                                type: "predicate",
                                probability: 0.98,
                            },
                        ],
                        usage: {
                            input_tokens: 61,
                            output_tokens: 0,
                            input_tokens_details: {
                                cached_tokens: 20,
                                cache_write_tokens: 30,
                            },
                        },
                    });
                },
            );
            const result = await generateTextPortkey(
                [{ role: "user", content: nativeContent }],
                {
                    model: "openai/gpt-6-luna-decisions",
                    stream,
                    modelConfig: {
                        ...findModelByName(
                            "openai/gpt-6-luna-decisions",
                        )?.config(),
                        authKey: "test-key",
                    },
                },
                vi.fn(),
            );
            expect(
                JSON.parse(String(result.choices?.[0]?.message?.content)),
            ).toEqual({
                ...answers,
                frustration: {
                    ...answers.frustration,
                    legend: Object.fromEntries(
                        nativeQuestions.frustration.criteria.map(
                            (criterion, index) => [String(index), criterion],
                        ),
                    ),
                },
            });
            expect(result.usage).toEqual({
                prompt_tokens: 61,
                completion_tokens: 0,
                total_tokens: 61,
                prompt_tokens_details: {
                    cached_tokens: 20,
                    cache_write_tokens: 30,
                },
            });
            if (stream) {
                if (!result.responseStream) throw new Error("Missing stream");
                const text = await new Response(
                    requireChatStreamUsage(result.responseStream),
                ).text();
                expect(text).toContain('"prompt_tokens":61');
                expect(text).toContain('"cached_tokens":20');
                expect(text).toContain('"cache_write_tokens":30');
                expect(text).toContain("data: [DONE]");
            }
        },
    );

    it.each([
        { answers: [] },
        { answers: [], usage: { input_tokens: 61, output_tokens: 0 } },
        { answers: {}, usage: { input_tokens: 61, output_tokens: 0 } },
        {
            answers: [
                { name: "is_urgent", type: "predicate", probability: 0.98 },
            ],
            usage: { input_tokens: -1, output_tokens: 0 },
        },
    ])("rejects invalid OpenAI answers or usage", async (response) => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json(response),
        );
        await expect(
            generateTextPortkey(
                [{ role: "user", content: nativeContent }],
                {
                    model: "openai/gpt-6-luna-decisions",
                    modelConfig: {
                        ...findModelByName(
                            "openai/gpt-6-luna-decisions",
                        )?.config(),
                        authKey: "test-key",
                    },
                },
                vi.fn(),
            ),
        ).rejects.toMatchObject({ status: 502 });
    });

    it("routes jaredpalmer/kev-4b to the decisions endpoint with its own id", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (input, init) => {
                expect(String(input)).toBe(
                    "https://openrouter.ai/api/alpha/decisions",
                );
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "jaredpalmer/kev-4b",
                });
                return Response.json({
                    model: "jaredpalmer/kev-4b-20260924",
                    answers,
                    usage: { input_tokens: 44, output_tokens: 76 },
                });
            });
        await generateTextPortkey(
            [{ role: "user", content: nativeContent }],
            {
                model: "jaredpalmer/kev-4b",
                modelConfig: { ...modelConfig, model: "jaredpalmer/kev-4b" },
            },
            vi.fn(),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["vercel", "openrouter"])(
        "forwards Microsoft Decision-1's %s pin to its native request",
        async (provider) => {
            const config = findModelByName(
                `microsoft/microsoft-decision-1:${provider}`,
            )?.config();
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockImplementationOnce(async (_input, init) => {
                    expect(JSON.parse(String(init?.body))).toEqual({
                        ...(config?.defaultOptions as Record<string, unknown>),
                        state: nativeState,
                        questions: nativeQuestions,
                        model: "microsoft/microsoft-decision-1",
                    });
                    return Response.json({
                        model: "microsoft-decision-1",
                        answers,
                        usage: { input_tokens: 44, output_tokens: 1 },
                    });
                });
            await callSystemOne([{ role: "user", content: nativeContent }], {
                modelConfig: { ...config, authKey: "test-key" },
                provider: { only: ["cloudflare"] },
            });
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        },
    );

    it("routes microsoft/microsoft-decision-1 to its Azure deployment with an api-key header", async () => {
        const azureEndpoint =
            "https://myceli-prod-eastus.cognitiveservices.azure.com/providers/microsoft/v1/systemone";
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (input, init) => {
                expect(String(input)).toBe(azureEndpoint);
                const headers = new Headers(init?.headers);
                expect(headers.get("api-key")).toBe("test-key");
                expect(headers.get("authorization")).toBeNull();
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    model: "decision-1",
                });
                return Response.json({
                    model: "microsoft-decision-1",
                    answers,
                    usage: { input_tokens: 126, output_tokens: 3 },
                });
            });
        await generateTextPortkey(
            [{ role: "user", content: nativeContent }],
            {
                model: "microsoft/microsoft-decision-1",
                modelConfig: {
                    ...modelConfig,
                    directEndpoint: azureEndpoint,
                    directAuthHeader: "api-key",
                    model: "decision-1",
                },
            },
            vi.fn(),
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("forwards jaredpalmer/kev-4b's provider pin on the native wire", async () => {
        const config = findModelByName("jaredpalmer/kev-4b")?.config();
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (_input, init) => {
                expect(JSON.parse(String(init?.body))).toMatchObject({
                    provider: {
                        "only": ["siliconflow/fp8"],
                        "ignore": ["cloudflare"],
                        "allow_fallbacks": false,
                    },
                    model: "jaredpalmer/kev-4b",
                });
                return Response.json({
                    model: "jaredpalmer/kev-4b",
                    answers,
                    usage: { input_tokens: 44, output_tokens: 1 },
                });
            });
        await callSystemOne([{ role: "user", content: nativeContent }], {
            modelConfig: { ...config, authKey: "test-key" },
            provider: { only: ["cloudflare"] },
        });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["liquid/d1", "liquid/d1:openrouter"])(
        "forwards Liquid D1's configured native pin for %s",
        async (model) => {
            const config = findModelByName(model)?.config();
            const fetchSpy = vi
                .spyOn(globalThis, "fetch")
                .mockImplementationOnce(async (url, init) => {
                    expect(String(url)).toBe(config?.directEndpoint);
                    expect(JSON.parse(String(init?.body))).toEqual({
                        ...(config?.defaultOptions as Record<string, unknown>),
                        state: nativeState,
                        questions: nativeQuestions,
                        model: "liquid/d1",
                    });
                    return Response.json({
                        model: "liquid/d1",
                        answers,
                        usage: { input_tokens: 95, output_tokens: 3 },
                    });
                });
            await callSystemOne([{ role: "user", content: nativeContent }], {
                modelConfig: { ...config, authKey: "test-key" },
                provider: { only: ["cloudflare"] },
            });
            expect(fetchSpy).toHaveBeenCalledTimes(1);
        },
    );

    it("forwards native state and questions in one message and returns native answers", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (input, init) => {
                expect(String(input)).toBe(
                    "https://openrouter.ai/api/alpha/decisions",
                );
                expect(init?.method).toBe("POST");
                expect(new Headers(init?.headers).get("authorization")).toBe(
                    "Bearer test-key",
                );
                expect(new Headers(init?.headers).get("content-type")).toBe(
                    "application/json",
                );
                expect(JSON.parse(String(init?.body))).toEqual({
                    model: "typesafe/jev-1.14",
                    state: nativeState,
                    questions: nativeQuestions,
                });
                return Response.json({
                    model: "jev-1.13.0",
                    answers,
                    usage: { input_tokens: 312, output_tokens: 48 },
                });
            });
        const result = await callSystemOne(
            [{ role: "user", content: nativeContent }],
            { modelConfig },
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
            id: expect.stringMatching(/^systemone-/),
            object: "chat.completion",
            created: expect.any(Number),
            model: "jev-1.13.0",
            choices: [
                {
                    index: 0,
                    finish_reason: "stop",
                    message: { role: "assistant", content: expect.any(String) },
                },
            ],
            usage: {
                prompt_tokens: 312,
                completion_tokens: 48,
                total_tokens: 360,
            },
        });
        expect(
            JSON.parse(String(result.choices?.[0]?.message?.content)),
        ).toEqual(answers);
        // Internal routing metadata must not reach the OpenAI response body.
        expect(result.upstreamRequestUrl?.href).toBe(
            "https://openrouter.ai/api/alpha/decisions",
        );
        expect(JSON.parse(JSON.stringify(result))).not.toHaveProperty(
            "upstreamRequestUrl",
        );
    });

    it("routes typesafe/jev-1.14 directly with the configured upstream model", async () => {
        const payloadWithModel = JSON.stringify({
            model: "inner-model-must-not-route",
            state: nativeState,
            questions: nativeQuestions,
        });
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (input, init) => {
                expect(String(input)).toBe(
                    "https://openrouter.ai/api/alpha/decisions",
                );
                expect(JSON.parse(String(init?.body))).toEqual({
                    model: "jev-1.13.0",
                    state: nativeState,
                    questions: nativeQuestions,
                });
                expect(
                    new Headers(init?.headers).get("x-portkey-provider"),
                ).toBeNull();
                return Response.json({
                    model: "jev-1.13.0",
                    answers,
                    usage: { input_tokens: 312, output_tokens: 48 },
                });
            });
        const portkeyFetcher = vi.fn();
        await generateTextPortkey(
            [{ role: "user", content: payloadWithModel }],
            {
                model: "typesafe/jev-1.14",
                modelConfig: { ...modelConfig, model: "jev-1.13.0" },
            },
            portkeyFetcher,
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(portkeyFetcher).not.toHaveBeenCalled();
    });

    it("wraps the finished answers in an SSE stream with terminal usage", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                model: "jev-1.13.0",
                answers,
                usage: { input_tokens: 312, output_tokens: 48 },
            }),
        );
        const result = await callSystemOne(
            [{ role: "user", content: nativeContent }],
            { modelConfig, stream: true },
        );
        expect(result.stream).toBe(true);
        // The same validator billing runs the stream through; it appends an
        // error event instead of the terminator when usage is missing.
        const body = await new Response(
            requireChatStreamUsage(
                result.responseStream as ReadableStream<
                    Uint8Array<ArrayBuffer>
                >,
            ),
        ).text();
        expect(body).not.toContain("usage_missing");
        const events = body
            .split("\n\n")
            .filter(Boolean)
            .map((event) => event.replace(/^data: /, ""));
        expect(events.at(-1)).toBe("[DONE]");
        const chunks = events.slice(0, -1).map((event) => JSON.parse(event));
        expect(chunks).toHaveLength(2);
        expect(chunks[0]).toMatchObject({
            object: "chat.completion.chunk",
            model: "jev-1.13.0",
            choices: [
                {
                    index: 0,
                    finish_reason: "stop",
                    delta: { role: "assistant" },
                },
            ],
            usage: null,
        });
        expect(JSON.parse(chunks[0].choices[0].delta.content)).toEqual(answers);
        expect(chunks[1]).toMatchObject({
            choices: [],
            usage: {
                prompt_tokens: 312,
                completion_tokens: 48,
                total_tokens: 360,
            },
        });
    });

    it.each([
        [
            "a system message",
            [
                { role: "system", content: "Route the request." },
                { role: "user", content: nativeContent },
            ],
        ],
        [
            "an earlier conversation turn",
            [
                { role: "user", content: "hello" },
                { role: "assistant", content: "hi" },
                { role: "user", content: nativeContent },
            ],
        ],
    ])("reads the last user message past %s", async (_name, messages) => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockImplementationOnce(async (_input, init) => {
                expect(JSON.parse(String(init?.body))).toEqual({
                    model: "typesafe/jev-1.14",
                    state: nativeState,
                    questions: nativeQuestions,
                });
                return Response.json({
                    model: "jev-1.13.0",
                    answers,
                    usage: { input_tokens: 312, output_tokens: 48 },
                });
            });
        await callSystemOne(messages, { modelConfig });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it.each([
        ["no messages", []],
        [
            "non-string content",
            [
                {
                    role: "user",
                    content: [{ type: "text", text: nativeContent }],
                },
            ],
        ],
        ["no user message", [{ role: "assistant", content: nativeContent }]],
    ])("rejects an unsupported message layout: %s", async (_name, messages) => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            callSystemOne(messages, { modelConfig }),
        ).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining("a user message"),
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
        ["not json", "not json"],
        ["an array", "[]"],
        ["missing state", '{"questions":{}}'],
        ["missing questions", '{"state":"Payment failed."}'],
    ])("rejects a malformed native payload: %s", async (_name, content) => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            callSystemOne([{ role: "user", content }], { modelConfig }),
        ).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining("https://docs.typesafe.ai/api"),
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("names the requested model when the request is malformed", async () => {
        await expect(
            callSystemOne([{ role: "user", content: "not json" }], {
                modelConfig: { ...modelConfig, model: "jaredpalmer/kev-4b" },
            }),
        ).rejects.toMatchObject({
            status: 400,
            message: expect.stringContaining(
                "jaredpalmer/kev-4b could not parse",
            ),
        });
    });

    it("reports missing credentials as server misconfiguration", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            callSystemOne([{ role: "user", content: nativeContent }], {
                modelConfig: { model: "jaredpalmer/kev-4b" },
            }),
        ).rejects.toMatchObject({
            status: 500,
            message:
                "The decisions route is not configured for jaredpalmer/kev-4b.",
        });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("preserves upstream status and sanitized response headers", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            new Response("quota exceeded", {
                status: 429,
                headers: {
                    "retry-after": "10",
                    "x-api-key": "upstream-test-key",
                },
            }),
        );
        await expect(
            callSystemOne([{ role: "user", content: nativeContent }], {
                modelConfig,
            }),
        ).rejects.toMatchObject({
            status: 502,
            upstreamStatus: 429,
            message: "quota exceeded",
            responseBody: "quota exceeded",
            upstreamHeaders: { "retry-after": "10", "x-api-key": "[redacted]" },
        });
    });

    it("rejects a success response that omits usage", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({ model: "jev-1.13.0", answers }),
        );
        await expect(
            callSystemOne([{ role: "user", content: nativeContent }], {
                modelConfig,
            }),
        ).rejects.toMatchObject({ status: 502 });
    });
});

it.each(["cached_tokens", "cache_write_tokens"])(
    "rejects negative Decisions %s",
    async (field) => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({
                model: "gpt-6-luna-decisions",
                answers,
                usage: {
                    input_tokens: 100,
                    output_tokens: 0,
                    input_tokens_details: { [field]: -1 },
                },
            }),
        );
        await expect(
            callSystemOne([{ role: "user", content: nativeContent }], {
                modelConfig,
            }),
        ).rejects.toMatchObject({ status: 502 });
    },
);
