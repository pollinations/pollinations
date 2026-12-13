import {
    createMcpHandler,
    McpServer,
    readRequestBody,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readMcpRequestBody } from "../../../shared/mcp-request.ts";
import { withMcpUsageHeaders } from "../../../shared/mcp-usage.ts";
import { validateUserMediaUrl } from "../../../shared/user-media-url.ts";
import {
    calculateFfmpegCharge,
    FFMPEG_COST_PER_SECOND,
    FFMPEG_MAX_MEDIA_BYTES,
    FFMPEG_MAX_RUN_MS,
} from "./ffmpeg.js";

const MAX_SOURCE_REDIRECTS = 5;
const ADJUSTMENT_ID = "cloudflare.container.basic_runtime.v1";
const MIME_TYPES = {
    mp4: "video/mp4",
    webm: "video/webm",
    mov: "video/quicktime",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    wav: "audio/wav",
    flac: "audio/flac",
    ogg: "audio/ogg",
    gif: "image/gif",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
};

class ToolFailure extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

const sourceUrl = z.url().refine((value) => {
    const validation = validateUserMediaUrl(value);
    return validation.ok && validation.url.protocol === "https:";
}, "sources must be public HTTPS URLs without credentials");

function validateSourceUrl(value) {
    const validation = validateUserMediaUrl(value);
    if (!validation.ok || validation.url.protocol !== "https:") {
        throw new ToolFailure(400, "Source must be a public HTTPS URL");
    }
    return validation.url;
}

async function fetchSource(source, fetchImpl, createFixedLengthStream) {
    let url = validateSourceUrl(source);
    let response;
    for (let redirects = 0; ; redirects += 1) {
        response = await fetchImpl(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(15_000),
        });
        if (response.status < 300 || response.status >= 400) break;

        const location = response.headers.get("location");
        if (!location) {
            throw new ToolFailure(400, "Source redirect has no location");
        }
        if (redirects >= MAX_SOURCE_REDIRECTS) {
            throw new ToolFailure(400, "Source has too many redirects");
        }
        await response.body?.cancel();
        url = validateSourceUrl(new URL(location, url).toString());
    }
    if (!response.ok) {
        throw new ToolFailure(
            response.status >= 500 ? 502 : 400,
            `Source returned HTTP ${response.status}`,
        );
    }
    const contentLengthHeader = response.headers.get("content-length");
    const contentLength =
        contentLengthHeader === null ? Number.NaN : Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength <= 0) {
        throw new ToolFailure(502, "Source media size is unavailable");
    }
    if (contentLength > FFMPEG_MAX_MEDIA_BYTES) {
        throw new ToolFailure(413, "Source media exceeds 100 MB");
    }
    if (!response.body) {
        throw new ToolFailure(400, "Source returned no media");
    }
    const input = createFixedLengthStream(contentLength);
    response.body.pipeTo(input.writable).catch(() => undefined);
    return input.readable;
}

// Runs one container call, destroys the container, and bills its active time.
// `finish` turns the result into the tool's value while the container is alive.
async function inContainer(
    tool,
    env,
    dependencies,
    reportUsage,
    call,
    finish = (result) => result,
) {
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    const container = dependencies.getContainerImpl(
        env.FFMPEG,
        `ffmpeg-${requestId}`,
    );
    let responseStatus = 200;
    let errorMessage;
    let value;

    try {
        let result;
        try {
            result = await call(container, startedAt + FFMPEG_MAX_RUN_MS);
        } catch (error) {
            throw new ToolFailure(
                502,
                `FFmpeg container failed: ${error instanceof Error ? error.message : "Unknown error"}`,
            );
        }
        if (!result.ok) {
            throw new ToolFailure(422, result.stderr || "FFmpeg failed");
        }
        value = await finish(result);
    } catch (error) {
        responseStatus = error instanceof ToolFailure ? error.status : 502;
        errorMessage = error instanceof Error ? error.message : "FFmpeg failed";
    } finally {
        await container.destroy().catch(() => undefined);
    }

    const durationMs = Date.now() - startedAt;
    reportUsage({
        cost: calculateFfmpegCharge(durationMs),
        tool,
        status: responseStatus,
        adjustmentId: ADJUSTMENT_ID,
        adjustmentUnits: durationMs / 1000,
        error: errorMessage,
    });
    if (errorMessage) {
        throw new ToolFailure(responseStatus, errorMessage);
    }
    return value;
}

async function probeTool(params, env, dependencies, reportUsage) {
    const input = await fetchSource(
        params.source,
        dependencies.fetchImpl,
        dependencies.createFixedLengthStreamImpl,
    );
    const { info } = await inContainer(
        "probeMedia",
        env,
        dependencies,
        reportUsage,
        (container, deadlineMs) => container.probe(input, deadlineMs),
    );

    return {
        content: [
            {
                type: "text",
                text: JSON.stringify({ source: params.source, ...info }),
            },
        ],
    };
}

/**
 * FFmpeg argument guard: the tool's contract says arguments reference
 * downloaded sources by name (input0, input1, ...) and contain no URLs or
 * output paths, but nothing enforced it — an argument like
 * "file:///etc/passwd" or "https://evil/x" in an -i position makes ffmpeg
 * read a local container file or fetch an arbitrary URL, bypassing the
 * validated-sources policy entirely (the fetch-side HTTPS+redirect
 * revalidation never sees them). Enforce the contract: input references
 * are inputN names only, and no argument may carry a protocol or a path.
 */
const INPUT_REFERENCE_PATTERN = /^input\d+$/;
const PROTOCOL_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const PATH_LIKE_PATTERN = /^(\/|\\|\.\.?[\\/])/;

function validateFfmpegArgs(args) {
    for (const arg of args) {
        if (INPUT_REFERENCE_PATTERN.test(arg)) continue;
        if (PROTOCOL_PATTERN.test(arg)) {
            throw new ToolFailure(
                400,
                "FFmpeg arguments must not contain URLs. Reference downloaded sources as input0, input1, ...",
            );
        }
        if (PATH_LIKE_PATTERN.test(arg)) {
            throw new ToolFailure(
                400,
                "FFmpeg arguments must not contain file paths. Reference downloaded sources as input0, input1, ...",
            );
        }
    }
}

async function runTool(params, env, dependencies, reportUsage) {
    validateFfmpegArgs(params.args);
    const inputs = await Promise.all(
        params.sources.map((source) =>
            fetchSource(
                source,
                dependencies.fetchImpl,
                dependencies.createFixedLengthStreamImpl,
            ),
        ),
    );
    const output = await inContainer(
        "runFfmpeg",
        env,
        dependencies,
        reportUsage,
        (container, deadlineMs) =>
            container.run(
                inputs,
                params.args,
                params.outputExtension,
                deadlineMs,
            ),
        async (result) => {
            const contentType =
                MIME_TYPES[params.outputExtension.toLowerCase()] ??
                "application/octet-stream";
            const mediaBody = dependencies.createFixedLengthStreamImpl(
                result.bytes,
            );
            result.output.pipeTo(mediaBody.writable).catch(() => undefined);
            try {
                return await env.MEDIA.upload(mediaBody.readable, {
                    contentType,
                    fileName: `ffmpeg.${params.outputExtension}`,
                    size: result.bytes,
                });
            } catch (error) {
                throw new ToolFailure(
                    502,
                    `Media upload failed: ${error instanceof Error ? error.message : "Unknown error"}`,
                );
            }
        },
    );

    return {
        content: [
            {
                type: "resource_link",
                uri: output.url,
                name: "FFmpeg output",
                mimeType: output.contentType,
            },
            {
                type: "text",
                text: JSON.stringify({
                    sources: params.sources,
                    args: params.args,
                    outputExtension: params.outputExtension,
                    url: output.url,
                    mimeType: output.contentType,
                }),
            },
        ],
    };
}

function buildServer(env, dependencies, reportUsage) {
    const server = new McpServer(
        { name: "pollinations-ffmpeg-mcp", version: "0.1.0" },
        {
            instructions:
                'Run native FFmpeg commands against public HTTPS media. Sources are saved as input0, input1, and so on. Reference those exact names in arguments, for example ["-i", "input0", "-vf", "scale=1280:-2"]; never repeat source URLs. Pollinations hosts the output.',
            capabilities: { tools: {} },
        },
    );
    server.registerTool(
        "runFfmpeg",
        {
            description: `Run native FFmpeg arguments against public HTTPS media and return an unlisted hosted resource link. Sources are available as input0, input1, and so on. Reference those exact names, include each needed -i argument, and omit ffmpeg, source URLs, and the output path. Example: ["-i", "input0", "-vf", "scale=1280:-2"]. Maximum size per input/output is 100 MB and runtime is ${FFMPEG_MAX_RUN_MS / 1000} seconds. Billed at $${FFMPEG_COST_PER_SECOND.toFixed(8)} per active second.`,
            inputSchema: z.object({
                sources: z
                    .array(sourceUrl)
                    .min(1)
                    // Room for slideshows and concat manifests; inputs stream
                    // into the billed container, not Worker memory.
                    .max(128, "at most 128 sources per run")
                    .describe(
                        "Ordered source URLs, saved as input0, input1, and so on.",
                    ),
                args: z
                    .array(z.string().min(1).max(1024))
                    .min(2, "args must include at least -i and input0")
                    // 128 "-i inputN" pairs plus filters and codec flags.
                    .max(512)
                    .describe(
                        'FFmpeg arguments before the output path. Reference downloaded sources by their exact names, such as ["-i", "input0"]. Do not include ffmpeg, source URLs, or an output path.',
                    ),
                outputExtension: z
                    .string()
                    .regex(
                        /^[a-zA-Z0-9]{1,16}$/,
                        "outputExtension must contain only letters and numbers",
                    )
                    .describe(
                        "Output filename extension without a dot. Any single-file format supported by FFmpeg is accepted.",
                    ),
            }),
        },
        (params) => runTool(params, env, dependencies, reportUsage),
    );
    server.registerTool(
        "probeMedia",
        {
            description: `Inspect public HTTPS media with ffprobe and return its format and stream metadata (duration, codec, resolution, bitrate, frame rate) as JSON. Use before runFfmpeg to confirm duration or dimensions instead of guessing them. Maximum input size is 100 MB. Billed at $${FFMPEG_COST_PER_SECOND.toFixed(8)} per active second.`,
            inputSchema: z.object({
                source: sourceUrl.describe(
                    "Public HTTPS URL of the media to inspect.",
                ),
            }),
        },
        (params) => probeTool(params, env, dependencies, reportUsage),
    );
    return server;
}

export function createWorker({
    fetchImpl,
    getContainerImpl,
    createFixedLengthStreamImpl,
}) {
    const dependencies = {
        fetchImpl,
        getContainerImpl,
        createFixedLengthStreamImpl,
    };
    return {
        async fetch(request, env) {
            const url = new URL(request.url);
            if (url.pathname !== "/") {
                return new Response("Not found", { status: 404 });
            }
            const requestBody = await readMcpRequestBody(
                request,
                readRequestBody,
            );
            if (requestBody instanceof Response) return requestBody;

            let usage;
            const handler = createMcpHandler(
                () =>
                    buildServer(env, dependencies, (reportedUsage) => {
                        usage = reportedUsage;
                    }),
                {
                    onerror: (error) => console.error(error),
                },
            );
            const response = await handler.fetch(request, requestBody);
            // The stateless handler may finish a tool while its small JSON
            // response body is being read. Materialize it before attaching the
            // usage reported by that tool.
            const body = await response.arrayBuffer();
            return withMcpUsageHeaders(new Response(body, response), usage);
        },
    };
}
