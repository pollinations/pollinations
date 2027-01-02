import chalk from "chalk";
import { Command } from "commander";
import { gen, requireKey } from "../lib/api.js";
import {
    fail,
    formatDollars,
    getOutputMode,
    printInfo,
    printResult,
    printSuccess,
    printTable,
} from "../lib/output.js";

const PRICE_FLAGS = [
    ["--prompt-text-price <number>", "Prompt text token price"],
    ["--prompt-cached-price <number>", "Prompt cached token price"],
    ["--prompt-cache-write-price <number>", "Prompt cache write token price"],
    ["--prompt-audio-price <number>", "Prompt audio token price"],
    ["--prompt-image-price <number>", "Prompt image token price"],
    ["--completion-text-price <number>", "Completion text token price"],
    [
        "--completion-reasoning-price <number>",
        "Completion reasoning token price",
    ],
    [
        "--completion-audio-price <number>",
        "Completion audio token price (speech models: per input character, or per UTF-8 byte with --speech-pricing byte)",
    ],
    [
        "--completion-image-price <number>",
        "Generated-image price (per image when --image-pricing request; per token when --image-pricing tokens)",
    ],
    ["--completion-video-price <number>", "Generated-video price per second"],
] as const;

const PRICE_OPTION_KEYS = [
    "promptTextPrice",
    "promptCachedPrice",
    "promptCacheWritePrice",
    "promptAudioPrice",
    "promptImagePrice",
    "completionTextPrice",
    "completionReasoningPrice",
    "completionAudioPrice",
    "completionImagePrice",
    "completionVideoPrice",
] as const;

type PriceOptionKey = (typeof PRICE_OPTION_KEYS)[number];

const PENDING_KEYS = [
    "visibility",
    "paidOnly",
    "imagePricing",
    "speechPricing",
    ...PRICE_OPTION_KEYS,
] as const;

interface MyModelBase {
    id: string;
    modelId: string;
    name: string;
    title: string;
    description: string | null;
    api?: "chat_completions" | "responses";
    url?: string;
    baseUrl?: string;
    upstreamModel?: string;
    visibility: "private" | "unlisted" | "public";
    // Queued visibility/pricing that only applies at effectiveAt.
    pending: { effectiveAt: string; [key: string]: unknown } | null;
    createdAt: string;
    updatedAt: string;
    [key: string]: unknown;
}

interface ProxyMyModel extends MyModelBase {
    type: "proxy";
    paidOnly: boolean;
    modality:
        | "text"
        | "image"
        | "video"
        | "transcription"
        | "speech"
        | "embedding";
    imagePricing: "request" | "tokens";
    speechPricing: "character" | "byte";
    completionImagePrice: number;
    completionVideoPrice: number;
    // /account/my-models/test detects edit support from endpoint probes.
    inputModalities: string[];
    requiredSafetyFeatures: string[];
    fallbacks: string[];
}

interface PromptAgentMyModel extends MyModelBase {
    type: "prompt_agent";
}

interface CodeAgentMyModel extends MyModelBase {
    type: "code_agent";
}

interface EndpointAgentMyModel extends MyModelBase {
    type: "endpoint_agent";
    perUserRpm: number | null;
}

type MyModel =
    | ProxyMyModel
    | PromptAgentMyModel
    | CodeAgentMyModel
    | EndpointAgentMyModel;

function addPriceOptions(command: Command): Command {
    for (const [flag, description] of PRICE_FLAGS) {
        command.option(flag, description);
    }
    return command;
}

function readPriceOptions(opts: Record<string, unknown>) {
    const prices: Partial<Record<PriceOptionKey, number>> = {};
    for (const key of PRICE_OPTION_KEYS) {
        if (opts[key] === undefined) continue;
        const value = Number(opts[key]);
        if (!Number.isFinite(value) || value < 0) {
            fail(
                `--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be a non-negative number`,
            );
        }
        prices[key] = value;
    }
    return prices;
}

function commaSeparatedList(value: unknown): string[] {
    return String(value)
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
}

function endpointTarget(opts: Record<string, unknown>, required: boolean) {
    if (
        opts.api !== undefined ||
        opts.url !== undefined ||
        (required && (opts.modality ?? "text") === "text")
    ) {
        if (opts.baseUrl !== undefined) {
            fail("Text endpoints use --api and --url; omit --base-url");
        }
        if (opts.modality !== undefined && opts.modality !== "text") {
            fail("--api and --url are only supported for text endpoints");
        }
        if (opts.api !== "chat_completions" && opts.api !== "responses") {
            fail("--api must be 'chat_completions' or 'responses'");
        }
        if (!opts.url) fail("--api and --url must be provided together");
        return { api: opts.api, url: opts.url };
    }
    if (required && !opts.baseUrl) fail("--base-url is required for media");
    return opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {};
}

export function modelBody(
    opts: Record<string, unknown>,
    includeRequired: boolean,
) {
    const body: Record<string, unknown> = {
        ...readPriceOptions(opts),
        ...endpointTarget(opts, includeRequired),
    };
    const fields = [
        ["name", "name"],
        ["title", "title"],
        ["description", "description"],
        ["upstreamModel", "upstreamModel"],
        ["bearerToken", "bearerToken"],
        ["paidOnly", "paidOnly"],
    ] as const;

    for (const [optionKey, bodyKey] of fields) {
        if (opts[optionKey] !== undefined) body[bodyKey] = opts[optionKey];
    }

    if (opts.visibility !== undefined) {
        if (
            opts.visibility !== "private" &&
            opts.visibility !== "unlisted" &&
            opts.visibility !== "public"
        ) {
            fail("--visibility must be 'private', 'unlisted', or 'public'");
        }
        body.visibility = opts.visibility;
    }

    // Create only. UpdateEndpointSchema has no modality — a model's family
    // is fixed at registration, so update must not send this field.
    if (includeRequired && opts.modality !== undefined) {
        if (
            opts.modality !== "text" &&
            opts.modality !== "image" &&
            opts.modality !== "video" &&
            opts.modality !== "transcription" &&
            opts.modality !== "speech" &&
            opts.modality !== "embedding"
        ) {
            fail(
                "--modality must be 'text', 'image', 'video', 'transcription', 'speech', or 'embedding'",
            );
        }
        body.modality = opts.modality;
    }

    if (opts.imagePricing !== undefined) {
        if (opts.imagePricing !== "request" && opts.imagePricing !== "tokens") {
            fail("--image-pricing must be 'request' or 'tokens'");
        }
        body.imagePricing = opts.imagePricing;
    }

    if (opts.speechPricing !== undefined) {
        if (
            opts.speechPricing !== "character" &&
            opts.speechPricing !== "byte"
        ) {
            fail("--speech-pricing must be 'character' or 'byte'");
        }
        body.speechPricing = opts.speechPricing;
    }

    // An empty string clears the list, which is why this checks for the flag
    // being present rather than for a truthy value.
    if (opts.fallbacks !== undefined) {
        body.fallbacks = commaSeparatedList(opts.fallbacks);
    }

    if (opts.inputModalities !== undefined) {
        body.inputModalities = commaSeparatedList(opts.inputModalities);
    }

    if (opts.requiredSafety !== undefined) {
        body.requiredSafetyFeatures =
            String(opts.requiredSafety).trim() === "none"
                ? []
                : commaSeparatedList(opts.requiredSafety);
    }

    // Commander sets `streaming: false` only for --no-streaming.
    if (opts.streaming === false) body.advertised = { streaming: false };

    if (includeRequired) {
        for (const required of ["name", "title"]) {
            if (!body[required]) {
                fail(
                    `--${required.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} is required`,
                );
            }
        }
        if (!body.bearerToken) fail("--bearer-token is required");
    }

    return body;
}

function printModels(models: MyModel[]) {
    if (getOutputMode() === "json") {
        printResult(models);
        return;
    }
    printTable(
        models.map((model) => ({
            id: chalk.dim(model.id),
            model: chalk.hex("#a78bfa").bold(model.modelId),
            title: model.title,
            type: model.type,
            modality: model.type === "proxy" ? model.modality : "text",
            // Price and billing mode read as one unit, so they share a cell
            // rather than widening an already wide table by two columns.
            image_price:
                model.type === "proxy" && model.modality === "image"
                    ? `${model.completionImagePrice}/${model.imagePricing === "tokens" ? "token" : "req"}`
                    : "-",
            video_price:
                model.type === "proxy" && model.modality === "video"
                    ? `${model.completionVideoPrice}/sec`
                    : "-",
            inputs:
                model.type === "proxy"
                    ? model.inputModalities?.join(", ") || "-"
                    : "-",
            visibility:
                model.type === "proxy" && model.paidOnly
                    ? `${model.visibility} (paid only)`
                    : model.visibility,
            upstream:
                model.type === "proxy" && model.modality === "video"
                    ? "-"
                    : (model.upstreamModel ?? "-"),
            api:
                model.type === "prompt_agent" || model.type === "code_agent"
                    ? "responses"
                    : (model.api ?? "-"),
            endpoint: model.url ?? model.baseUrl ?? "-",
            fallbacks:
                model.type === "proxy"
                    ? model.fallbacks?.join(", ") || "-"
                    : "-",
            description: model.description ?? "-",
        })),
        [
            "id",
            "model",
            "title",
            "type",
            "modality",
            "image_price",
            "video_price",
            "inputs",
            "visibility",
            "upstream",
            "api",
            "endpoint",
            "fallbacks",
            "description",
        ],
    );
    // Below the table so last-column truncation cannot hide it.
    for (const model of models) {
        const pending = model.pending;
        if (!pending) continue;
        const changes = PENDING_KEYS.filter(
            (key) => pending[key] !== undefined && pending[key] !== model[key],
        ).map((key) => `${key} ${model[key] ?? "-"} → ${pending[key]}`);
        printInfo(
            `Changes queued for ${model.modelId}, effective ${pending.effectiveAt}${changes.length > 0 ? `: ${changes.join(", ")}` : ""}`,
        );
    }
}

const list = new Command("list")
    .description("List models owned by your account")
    .action(async () => {
        const key = requireKey();
        try {
            const res = await gen<{ data: MyModel[] }>("/account/my-models", {
                apiKey: key,
            });
            printModels(res.data ?? []);
        } catch (err) {
            fail("Failed to list my models", err);
        }
    });

const create = addPriceOptions(
    new Command("create")
        .description("Register a community model endpoint")
        .requiredOption("--name <name>", "Model name")
        .requiredOption("--title <title>", "Display title shown in the catalog")
        .option("--description <text>", "Model description")
        .option(
            "--base-url <url>",
            "Media API base URL, or exact video endpoint URL",
        )
        .option(
            "--api <api>",
            "Text upstream API: chat_completions or responses",
        )
        .option("--url <url>", "Exact text endpoint URL for the selected API")
        .option(
            "--upstream-model <model>",
            "Upstream model id (not used for video)",
        )
        .option("--bearer-token <token>", "Upstream bearer token")
        .option(
            "--visibility <visibility>",
            "Model visibility: private (default), unlisted, or public",
        )
        .option(
            "--paid-only",
            "Only accept the paid balance, for a pay-as-you-go upstream whose cost the free Quest balance would not cover",
        )
        .option("--no-paid-only", "Accept Quest or paid balance (default)")
        .option(
            "--fallbacks <ids>",
            "Comma-separated community model ids tried in order when this model's upstream fails; empty string clears them",
        )
        .option(
            "--input-modalities <types>",
            "Comma-separated accepted inputs: text,image,audio,video",
        )
        .option(
            "--required-safety <features>",
            "Comma-separated required checks: privacy,secrets,sexual,violence,shield; none clears them",
        )
        .option(
            "--modality <modality>",
            "Model family: text (default), image, video, transcription, speech, or embedding",
        )
        .option(
            "--image-pricing <mode>",
            "Image billing: request (per image, default) or tokens",
        )
        .option(
            "--speech-pricing <unit>",
            "Speech billing unit: character (default) or byte (UTF-8)",
        )
        .option(
            "--no-streaming",
            "Text endpoint has no SSE (`my-models test` reports streaming: false); stream: true calls get the whole answer at once",
        ),
).action(async (opts) => {
    const key = requireKey();
    try {
        const created = await gen<MyModel>("/account/my-models", {
            apiKey: key,
            method: "POST",
            body: modelBody(opts, true),
        });
        if (getOutputMode() === "json") printResult(created);
        else {
            printSuccess(`Model registered: ${created.modelId}`);
            printModels([created]);
            printInfo("It can take a minute or two before this is callable.");
        }
    } catch (err) {
        fail("Failed to create model", err);
    }
});

const update = addPriceOptions(
    new Command("update")
        .description("Update one of your models")
        .argument("<id>", "Model id")
        .option("--name <name>", "Model name")
        .option("--title <title>", "Display title shown in the catalog")
        .option("--description <text>", "Model description")
        .option(
            "--base-url <url>",
            "Media API base URL, or exact video endpoint URL",
        )
        .option(
            "--api <api>",
            "Text upstream API: chat_completions or responses (requires --url)",
        )
        .option("--url <url>", "Exact text endpoint URL (requires --api)")
        .option(
            "--upstream-model <model>",
            "Upstream model id (not used for video)",
        )
        .option("--bearer-token <token>", "Upstream bearer token")
        .option(
            "--visibility <visibility>",
            "Model visibility: private, unlisted, or public",
        )
        .option(
            "--paid-only",
            "Only accept the paid balance, for a pay-as-you-go upstream whose cost the free Quest balance would not cover",
        )
        .option("--no-paid-only", "Accept Quest or paid balance")
        .option(
            "--fallbacks <ids>",
            "Comma-separated community model ids tried in order when this model's upstream fails; empty string clears them",
        )
        .option(
            "--input-modalities <types>",
            "Comma-separated accepted inputs: text,image,audio,video",
        )
        .option(
            "--required-safety <features>",
            "Comma-separated required checks: privacy,secrets,sexual,violence,shield; none clears them",
        )
        // No --modality here on purpose: UpdateEndpointSchema has no modality
        // field, so a registered model's family is fixed at creation.
        .option(
            "--image-pricing <mode>",
            "Image billing: request (per image) or tokens",
        )
        .option(
            "--speech-pricing <unit>",
            "Speech billing unit: character or byte (UTF-8)",
        ),
).action(async (id, opts) => {
    const key = requireKey();
    try {
        const updated = await gen<MyModel>(
            `/account/my-models/${encodeURIComponent(id)}/update`,
            {
                apiKey: key,
                method: "POST",
                body: modelBody(opts, false),
            },
        );
        if (getOutputMode() === "json") printResult(updated);
        else {
            printSuccess(`Model updated: ${updated.modelId}`);
            printModels([updated]);
            printInfo("It can take a minute or two before this is callable.");
        }
    } catch (err) {
        fail("Failed to update model", err);
    }
});

const remove = new Command("delete")
    .description("Delete one of your models")
    .argument("<id>", "Model id")
    .action(async (id) => {
        const key = requireKey();
        try {
            await gen<{ id: string }>(
                `/account/my-models/${encodeURIComponent(id)}`,
                {
                    apiKey: key,
                    method: "DELETE",
                },
            );
            printSuccess(`Model deleted: ${id}`);
            if (getOutputMode() === "json") printResult({ id });
        } catch (err) {
            fail("Failed to delete model", err);
        }
    });

const models = new Command("models")
    .description("List upstream models from an endpoint before registering it")
    .requiredOption("--base-url <url>", "OpenAI-compatible base URL")
    .requiredOption("--bearer-token <token>", "Upstream bearer token")
    .action(async (opts) => {
        const key = requireKey();
        try {
            const res = await gen<{ data: unknown[] }>(
                "/account/my-models/models",
                {
                    apiKey: key,
                    method: "POST",
                    body: {
                        baseUrl: opts.baseUrl,
                        bearerToken: opts.bearerToken,
                    },
                },
            );
            const modelIds = res.data ?? [];
            if (getOutputMode() === "json") printResult(modelIds);
            else
                printTable(
                    modelIds.map((model) => ({ model })),
                    ["model"],
                );
        } catch (err) {
            fail("Failed to fetch upstream models", err);
        }
    });

const test = new Command("test")
    .description("Test an endpoint/model before registering it")
    .option(
        "--base-url <url>",
        "Media API base URL, or exact video endpoint URL",
    )
    .option("--api <api>", "Text upstream API: chat_completions or responses")
    .option("--url <url>", "Exact text endpoint URL for the selected API")
    .requiredOption("--bearer-token <token>", "Upstream bearer token")
    .option("--model <model>", "Upstream model id (not used for video)")
    .option(
        "--modality <modality>",
        "Model family: text (default), image, video, transcription, speech, or embedding",
    )
    .action(async (opts) => {
        const key = requireKey();
        if (
            opts.modality !== undefined &&
            opts.modality !== "text" &&
            opts.modality !== "image" &&
            opts.modality !== "video" &&
            opts.modality !== "transcription" &&
            opts.modality !== "speech" &&
            opts.modality !== "embedding"
        ) {
            fail(
                "--modality must be 'text', 'image', 'video', 'transcription', 'speech', or 'embedding'",
            );
        }
        const modality = opts.modality ?? "text";
        const target = endpointTarget(opts, true);
        if (modality !== "video" && !opts.model) {
            fail("--model is required unless --modality is video");
        }
        try {
            const res = await gen<Record<string, unknown>>(
                "/account/my-models/test",
                {
                    apiKey: key,
                    method: "POST",
                    body: {
                        ...target,
                        bearerToken: opts.bearerToken,
                        ...(opts.model && { model: opts.model }),
                        modality,
                    },
                },
            );
            printResult(res);
        } catch (err) {
            fail("Failed to test model", err);
        }
    });

// Response of GET /account/my-models/:id/health (owner-only, 7 UTC days).
interface ModelHealthReport {
    days: { day: string; succeeded: number; failed: number }[];
    failures: {
        status: number;
        code: string;
        host: string;
        failures: number;
        counted: number;
        fromPollinations: number;
        fromOwner: number;
        lastAt: string;
        message: string;
    }[];
    runs: {
        id: string;
        startedAt: string;
        status: number;
        durationMs: number;
        cost: number;
        modelCalls: number;
        toolCalls: number;
        error: string;
    }[];
}

// Catalog health: the latest 50 final calls, which decide the listing.
interface ListingHealth {
    success_rate: number | null;
    requests: number;
    // The catalog's verdict: once hidden, a model returns only above 85%.
    listed?: boolean;
}

// Same rule as isModelReliable in shared/model-health.ts, which this
// standalone package cannot import.
const isListed = (rate: number | null, requests: number) =>
    rate === null || (requests > 0 && requests < 5) || rate > 80;

const percent = (succeeded: number, total: number) =>
    total ? `${((succeeded / total) * 100).toFixed(1)}%` : "-";

function printHealth(
    report: ModelHealthReport,
    visibility: MyModel["visibility"] | undefined,
    listing?: ListingHealth,
) {
    const succeeded = report.days.reduce((sum, d) => sum + d.succeeded, 0);
    const calls = succeeded + report.days.reduce((sum, d) => sum + d.failed, 0);
    if (listing && listing.success_rate !== null) {
        const listed =
            listing.listed ?? isListed(listing.success_rate, listing.requests);
        const verdict = listed ? chalk.green("listed") : chalk.red("hidden");
        process.stdout.write(
            `${listing.success_rate.toFixed(1)}% success over the last ${listing.requests} calls · ${verdict} (listing needs over 80%; once hidden, it returns above 85%)\n`,
        );
    } else {
        // No catalog rate: not public, or public and listed until calls count.
        const status =
            visibility !== "public"
                ? ` · ${visibility ?? "private"}, not listed`
                : listing
                  ? " · listed"
                  : "";
        process.stdout.write(
            calls
                ? `${percent(succeeded, calls)} success over ${calls} calls in 7 days${status}\n`
                : `No calls in the last 7 days${status}\n`,
        );
    }
    printTable(
        report.days.map((d) => ({
            day: d.day,
            succeeded: d.succeeded,
            failed: d.failed,
            success: percent(d.succeeded, d.succeeded + d.failed),
        })),
    );
    if (report.failures.length === 0) {
        printInfo("No failed calls in the last 7 days.");
    } else {
        printInfo(
            "Final failures were the answer a caller got; the rest were retried.",
        );
        printTable(
            report.failures.map((f) => ({
                failure: [f.status, f.code, f.host].filter(Boolean).join(" · "),
                failed: f.failures,
                final: f.counted,
                checks: f.fromPollinations,
                yours: f.fromOwner,
                last: f.lastAt,
                message: f.message,
            })),
        );
    }
    if (report.failures.some((f) => f.code === "usage_missing")) {
        printInfo(
            "usage_missing: report `usage` at the end of every answer, also when streaming. See https://github.com/pollinations/pollinations/blob/main/BRING_YOUR_OWN_MODEL.md#fallbacks-and-health",
        );
    }
    if (report.runs.length > 0) {
        printTable(
            report.runs.map((r) => ({
                started: r.startedAt,
                status: r.status,
                seconds: (r.durationMs / 1000).toFixed(1),
                cost: formatDollars(r.cost),
                generations: r.modelCalls,
                tools: r.toolCalls,
                error: r.error || "-",
            })),
        );
    }
}

const health = new Command("health")
    .description(
        "Show a model's success rate, listing status, and failures over the last 7 days",
    )
    .argument("<id>", "Model id")
    .action(async (id) => {
        const key = requireKey();
        try {
            const [report, owned] = await Promise.all([
                gen<ModelHealthReport>(
                    `/account/my-models/${encodeURIComponent(id)}/health`,
                    { apiKey: key },
                ),
                gen<{ data: MyModel[] }>("/account/my-models", { apiKey: key }),
            ]);
            const model = owned.data?.find((m) => m.id === id);
            // Only public models are listed. The listing verdict uses catalog
            // health; without it, fall back to the 7-day numbers.
            const isPublic = model?.visibility === "public";
            const listing = isPublic
                ? await gen<{ health?: ListingHealth }>(
                      `/v1/models/${model.modelId}`,
                      { apiKey: key },
                  ).then(
                      (entry) => entry.health,
                      () => undefined,
                  )
                : undefined;
            if (getOutputMode() === "json") {
                printResult({ ...report, listing: listing ?? null });
            } else printHealth(report, model?.visibility, listing);
        } catch (err) {
            fail("Failed to load model health", err);
        }
    });

export const myModelsCommand = new Command("my-models")
    .description(
        "Manage private and published community text, image, video, transcription, speech, and embedding models",
    )
    .addCommand(list)
    .addCommand(create)
    .addCommand(update)
    .addCommand(remove)
    .addCommand(models)
    .addCommand(test)
    .addCommand(health);
