import { createParser } from "eventsource-parser";
import { pollinationsErrorFromResponse } from "./error-response.js";
import type {
    AccountBalance,
    AccountKey,
    AccountProfile,
    AccountQuestsResponse,
    AudioBinaryResponse,
    AudioGenerateOptions,
    AudioSpeechOptions,
    AudioSpeechWithTimestampsOptions,
    AudioSpeechWithTimestampsResponse,
    AudioTransformOptions,
    AuthorizeDeviceOptions,
    AuthorizeOptions,
    ChatOptions,
    ChatResponse,
    ChatStreamChunk,
    CreatedKey,
    CreateKeyOptions,
    DailyUsageOptions,
    DailyUsageResponse,
    DecisionOptions,
    DecisionResponse,
    DeveloperEarningsResponse,
    DeviceAuthorization,
    DeviceCodeResponse,
    DeviceTokenResponse,
    EarningsOptions,
    EmbeddingInput,
    EmbeddingsOptions,
    EmbeddingsResponse,
    ImageEditOptions,
    ImageGenerateOptions,
    ImageGenerateV1Options,
    ImageResponse,
    KeyInfo,
    KeyUsageOptions,
    MediaJobResult,
    MediaJobStatus,
    MediaJobSubmission,
    Message,
    Model3dGenerateOptions,
    Model3dResponse,
    ModelInfo,
    ModelKind,
    ModelStatusOptions,
    ModelStatusResponse,
    PollinationsConfig,
    RequestOptions,
    ResponsesEvent,
    ResponsesOptions,
    ResponsesResult,
    Site,
    SiteFile,
    SitesResponse,
    SpeechWordTiming,
    StemSeparationOptions,
    TextGenerateOptions,
    TranscribeOptions,
    TranscriptionDiarizedResponse,
    TranscriptionResponse,
    TranscriptionVerboseResponse,
    UploadOptions,
    UploadResponse,
    UsageOptions,
    UsageResponse,
    UserInfo,
    VideoGenerateOptions,
    VideoResponse,
} from "./types.js";
import { PollinationsError } from "./types.js";

export const DEFAULT_BASE_URL = "https://gen.pollinations.ai";
export const AUTH_BASE_URL = "https://enter.pollinations.ai";
const DEVICE_FLOW_CLIENT_ID = "pk_NgBAArhUeGvSRFba";
const DEVICE_FLOW_DEFAULT_SCOPE = "generate keys usage";
// Default timeouts in milliseconds
const DEFAULT_TIMEOUT = 300_000; // 5min for text/chat
const DEFAULT_IMAGE_TIMEOUT = 600_000; // 10min for images
const DEFAULT_VIDEO_TIMEOUT = 1_200_000; // 20min for videos

/** One item of an OpenAI-style image response */
type ImageItem = { url?: string; b64_json?: string; media_type?: string };

/** Adapt simple text input to the canonical chat request without SDK defaults. */
export function buildTextRequest(
    prompt: string,
    options: TextGenerateOptions = {},
): { messages: Message[]; options: ChatOptions } {
    if (!prompt || typeof prompt !== "string") {
        throw new PollinationsError(
            "Prompt is required and must be a string",
            "INVALID_INPUT",
            400,
        );
    }

    return {
        messages: [
            ...(options.systemPrompt
                ? [{ role: "system" as const, content: options.systemPrompt }]
                : []),
            { role: "user", content: prompt },
        ],
        options: {
            model: options.model,
            temperature: options.temperature,
            maxTokens: options.maxTokens,
            frequencyPenalty: options.frequencyPenalty,
            presencePenalty: options.presencePenalty,
            seed: options.seed,
            responseFormat: options.json ? { type: "json_object" } : undefined,
            signal: options.signal,
        },
    };
}

// Helper to get env var (works in Node.js, Deno, Bun, and edge runtimes)
export function getEnvVar(name: string): string | undefined {
    try {
        const g = globalThis as Record<string, unknown>;
        if (g.process && typeof g.process === "object") {
            const proc = g.process as {
                env?: Record<string, string | undefined>;
            };
            if (proc.env) return proc.env[name];
        }
        if (g.Deno && typeof g.Deno === "object") {
            const deno = g.Deno as {
                env?: { get?: (k: string) => string | undefined };
            };
            if (deno.env?.get) return deno.env.get(name);
        }
    } catch {
        return undefined;
    }
    return undefined;
}

// Sleep helper for device-flow polling
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(signal.reason);
            return;
        }
        const abort = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
            reject(signal?.reason);
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", abort, { once: true });
    });
}

// Fetch with timeout using AbortController
// Keep timeout and cancellation active until the response consumer finishes.
async function fetchWithTimeout<T>(
    url: string,
    options: RequestInit,
    timeoutMs: number,
    externalSignal: AbortSignal | undefined,
    consume: (response: Response) => Promise<T>,
): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    // If an external signal is provided, abort our controller when it aborts
    const abortHandler = externalSignal ? () => controller.abort() : undefined;
    if (externalSignal && abortHandler) {
        externalSignal.addEventListener("abort", abortHandler);
    }

    try {
        externalSignal?.throwIfAborted();
        const response = await fetch(url, {
            ...options,
            signal: controller.signal,
        });
        return await consume(response);
    } catch (err) {
        // Check if it was cancelled by external signal
        if (externalSignal?.aborted) {
            throw new PollinationsError(
                "Request was cancelled",
                "CANCELLED",
                499, // Client Closed Request
            );
        }
        if (controller.signal.aborted) {
            throw new PollinationsError(
                `Request timed out after ${timeoutMs}ms`,
                "TIMEOUT",
                408,
            );
        }
        throw err;
    } finally {
        clearTimeout(timeoutId);
        if (externalSignal && abortHandler) {
            externalSignal.removeEventListener("abort", abortHandler);
        }
    }
}

function usedBudget(
    reasoning: number | null | undefined,
    output: number | undefined,
    limit?: number,
): reasoning is number {
    return (
        typeof reasoning === "number" &&
        Number.isSafeInteger(reasoning) &&
        reasoning > 0 &&
        typeof output === "number" &&
        Number.isSafeInteger(output) &&
        reasoning <= output &&
        (limit == null || output === limit)
    );
}

function chatCompletionError(chunk: unknown): PollinationsError | null {
    if (!chunk || typeof chunk !== "object") return null;
    const { error, choices } = chunk as {
        error?: unknown;
        choices?: { finish_reason?: unknown }[];
    };
    const failed =
        Array.isArray(choices) &&
        choices.some((choice) => choice?.finish_reason === "error");
    if (error == null && !failed) return null;

    let message = "Chat completion failed";
    let status = 502;
    let code = "STREAM_ERROR";
    if (typeof error === "string") message = error;
    else if (error && typeof error === "object") {
        const {
            message: errorMessage,
            code: errorCode,
            status: errorStatus,
        } = error as { message?: unknown; code?: unknown; status?: unknown };
        if (typeof errorMessage === "string") message = errorMessage;
        const numericStatus = Number(errorStatus ?? errorCode);
        if (
            Number.isInteger(numericStatus) &&
            numericStatus >= 400 &&
            numericStatus <= 599
        ) {
            status = numericStatus;
        }
        if (
            typeof errorCode === "string" &&
            errorCode &&
            !Number.isFinite(Number(errorCode))
        ) {
            code = errorCode;
        }
    }
    return new PollinationsError(message, code, status);
}

function parseChatStreamData(data: string): ChatStreamChunk {
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        throw new PollinationsError(
            "Invalid JSON in chat completion stream",
            "MALFORMED_STREAM",
            502,
        );
    }
    const error = chatCompletionError(parsed);
    if (error) throw error;

    if (
        !parsed ||
        typeof parsed !== "object" ||
        !("choices" in parsed) ||
        !Array.isArray(parsed.choices) ||
        parsed.choices.some(
            (choice: unknown) =>
                choice === null ||
                typeof choice !== "object" ||
                Array.isArray(choice),
        )
    ) {
        throw new PollinationsError(
            "Invalid chat completion stream event",
            "MALFORMED_STREAM",
            502,
        );
    }
    return parsed as ChatStreamChunk;
}

function responsesError(
    error?: { message?: string; code?: string | null } | null,
): PollinationsError {
    return new PollinationsError(
        error?.message ?? "Response failed",
        error?.code ?? "RESPONSE_FAILED",
        502,
    );
}

function parseResponsesEvent(data: string): ResponsesEvent {
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        throw new PollinationsError(
            "Invalid JSON in Responses stream",
            "MALFORMED_STREAM",
            502,
        );
    }
    if (
        !parsed ||
        typeof parsed !== "object" ||
        !("type" in parsed) ||
        typeof parsed.type !== "string"
    ) {
        throw new PollinationsError(
            "Invalid Responses stream event",
            "MALFORMED_STREAM",
            502,
        );
    }
    return parsed as ResponsesEvent;
}

/**
 * Pollinations AI Client
 *
 * A comprehensive client for interacting with the Pollinations AI API.
 * Supports image, video, text, and audio generation.
 *
 * @example Basic usage
 * ```ts
 * const client = new Pollinations({ apiKey: 'your_api_key' });
 * const { buffer } = await client.image('A cute robot');
 * ```
 *
 * @example With environment variable (auto-detected)
 * ```ts
 * // Set POLLINATIONS_API_KEY in your environment
 * const client = new Pollinations();
 * ```
 */
export class Pollinations {
    private apiKey: string;
    private baseUrl: string;
    private textTimeout: number;
    private imageTimeout: number;
    private videoTimeout: number;
    private readonly onWarning: PollinationsConfig["onWarning"];
    private warnedAboutReasoning = false;

    constructor(config: PollinationsConfig = {}) {
        // Auto-detect API key from environment if not provided
        const apiKey = config.apiKey || getEnvVar("POLLINATIONS_API_KEY");

        if (!apiKey) {
            throw new PollinationsError(
                "API key is required. Get one for free at https://enter.pollinations.ai/keys",
                "API_KEY",
                401,
            );
        }

        this.onWarning = config.onWarning;
        this.apiKey = apiKey;
        this.baseUrl = config.baseUrl?.replace(/\/$/, "") || DEFAULT_BASE_URL;

        // Allow timeout to be a default fallback for all types
        const defaultTimeout = config.timeout ?? DEFAULT_TIMEOUT;
        this.textTimeout = config.textTimeout ?? defaultTimeout;
        this.imageTimeout =
            config.imageTimeout ??
            (config.timeout ? config.timeout : DEFAULT_IMAGE_TIMEOUT);
        this.videoTimeout =
            config.videoTimeout ??
            (config.timeout ? config.timeout : DEFAULT_VIDEO_TIMEOUT);
    }

    // ============================================================================
    // Private Helpers
    // ============================================================================

    private getHeaders(contentType?: string): Record<string, string> {
        const headers: Record<string, string> = {};
        if (contentType) {
            headers["Content-Type"] = contentType;
        }
        if (this.apiKey) {
            headers["Authorization"] = `Bearer ${this.apiKey}`;
        }
        return headers;
    }

    private async handleErrorResponse(response: Response): Promise<never> {
        throw await pollinationsErrorFromResponse(response);
    }

    private async getJson<T>(
        url: string,
        signal?: AbortSignal,
        read: (response: Response) => Promise<T> = async (response) => {
            const body = (await response.json()) as T;
            // Every default-read caller expects an object or array; a null
            // body is a malformed envelope, not a value of type T.
            if (body === null) {
                throw new PollinationsError(
                    "Invalid response",
                    "INVALID_RESPONSE",
                    502,
                );
            }
            return body;
        },
    ): Promise<T> {
        return fetchWithTimeout(
            url,
            { headers: this.getHeaders() },
            this.textTimeout,
            signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                return read(response);
            },
        );
    }

    private buildQueryParams(params: Record<string, unknown>): string {
        const searchParams = new URLSearchParams();

        for (const [key, value] of Object.entries(params)) {
            if (value === undefined || value === null) continue;

            if (Array.isArray(value)) {
                const separator = [
                    "image",
                    "reference_images",
                    "reference_videos",
                    "reference_audios",
                ].includes(key)
                    ? "|"
                    : ",";
                searchParams.set(key, value.join(separator));
            } else if (typeof value === "boolean") {
                searchParams.set(key, value ? "true" : "false");
            } else {
                searchParams.set(key, String(value));
            }
        }

        return searchParams.toString();
    }

    /** Remove keys whose value is undefined (mutates and returns the body). */
    private stripUndefined(
        body: Record<string, unknown>,
    ): Record<string, unknown> {
        for (const key of Object.keys(body)) {
            if (body[key] === undefined) delete body[key];
        }
        return body;
    }

    private buildMediaUrl(
        kind: "image" | "video" | "audio" | "3d",
        input: string,
        params: Record<string, unknown>,
    ): string {
        if (typeof input !== "string" || !input) {
            const label = kind === "audio" ? "Text" : "Prompt";
            throw new PollinationsError(
                `${label} is required and must be a string`,
                "INVALID_INPUT",
                400,
            );
        }
        const query = this.buildQueryParams(params);
        return `${this.baseUrl}/${kind}/${encodeURIComponent(input)}${query ? `?${query}` : ""}`;
    }

    // ============================================================================
    // Image Generation
    // ============================================================================

    /** Build image URL with all params (internal use) */
    private buildImageUrl(
        prompt: string,
        options: ImageGenerateOptions = {},
    ): string {
        return this.buildMediaUrl("image", prompt, {
            model: options.model,
            width: options.width,
            height: options.height,
            resolution: options.resolution,
            seed: options.seed,
            safe: options.safe,
            quality: options.quality,
            image: options.referenceImage,
            transparent: options.transparent,
            guidance_scale: options.guidanceScale,
            output_format: options.outputFormat,
            frame_count: options.frameCount,
            frame_duration_ms: options.frameDurationMs,
            reasoning: options.reasoning,
        });
    }

    /**
     * Generate an image URL from a text prompt.
     * Returns the stored media enclosure URL for sharing.
     * Throws NO_IMAGE_URL if the response has no enclosure URL.
     *
     * @example
     * ```ts
     * const url = await pollinations.imageUrl('A beautiful sunset over mountains');
     * // Use directly in <img src={url}> - no key exposed!
     * ```
     */
    async imageUrl(
        prompt: string,
        options: ImageGenerateOptions = {},
    ): Promise<string> {
        return this.fetchMediaUrl(
            prompt,
            () => this.buildImageUrl(prompt, options),
            this.imageTimeout,
            options.signal,
            "Image",
        );
    }

    private async fetchMedia<T>(
        prompt: string,
        buildUrl: () => string,
        timeout: number,
        signal: AbortSignal | undefined,
        read: (
            response: Response,
            storedUrl: string | undefined,
        ) => T | Promise<T>,
    ): Promise<T> {
        if (!prompt || typeof prompt !== "string") {
            throw new PollinationsError(
                "Prompt is required and must be a string",
                "INVALID_INPUT",
                400,
            );
        }

        return fetchWithTimeout(
            buildUrl(),
            { headers: this.getHeaders() },
            timeout,
            signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                const storedUrl = response.headers
                    .get("link")
                    ?.match(/<([^>]+)>;\s*rel="enclosure"/)?.[1];
                return read(response, storedUrl);
            },
        );
    }

    private async fetchMediaUrl(
        prompt: string,
        buildUrl: () => string,
        timeout: number,
        signal: AbortSignal | undefined,
        kind: "Image" | "Video",
    ): Promise<string> {
        return this.fetchMedia(
            prompt,
            buildUrl,
            timeout,
            signal,
            (response, storedUrl) => {
                void response.body?.cancel().catch(() => undefined);
                if (!storedUrl) {
                    throw new PollinationsError(
                        `${kind} response did not include a stored media URL (rel="enclosure" Link header)`,
                        kind === "Image" ? "NO_IMAGE_URL" : "NO_VIDEO_URL",
                        502,
                    );
                }
                return storedUrl;
            },
        );
    }

    /**
     * Generate an image and return it as binary data.
     *
     * @example
     * ```ts
     * const { buffer, contentType } = await pollinations.image('A cute robot');
     * // Save to file or process the buffer
     * ```
     */
    async image(
        prompt: string,
        options: ImageGenerateOptions = {},
    ): Promise<ImageResponse> {
        return this.fetchMedia(
            prompt,
            () => this.buildImageUrl(prompt, options),
            this.imageTimeout,
            options.signal,
            async (response, storedUrl) => {
                const buffer = await response.arrayBuffer();
                const contentType =
                    response.headers.get("content-type") || "image/jpeg";
                return { buffer, contentType, url: storedUrl ?? "" };
            },
        );
    }

    // ============================================================================
    // Image Editing
    // ============================================================================

    /**
     * Edit an image using the OpenAI-compatible endpoint (POST /v1/images/edits).
     * Accepts JSON with image URLs or multipart/form-data file uploads.
     *
     * @example
     * ```ts
     * const result = await pollinations.imageEdit('Make the sky purple', {
     *   image: 'https://example.com/photo.jpg',
     *   model: 'black-forest-labs/flux.1-kontext-pro',
     * });
     * ```
     */
    async imageEdit(
        prompt: string,
        options: ImageEditOptions = {},
    ): Promise<ImageResponse> {
        if (!prompt || typeof prompt !== "string") {
            throw new PollinationsError(
                "Prompt is required and must be a string",
                "INVALID_INPUT",
                400,
            );
        }

        const { image, model } = options;
        const images = Array.isArray(image) ? image : image ? [image] : [];
        let body: BodyInit;
        let headers: Record<string, string>;

        if (images.some((entry) => typeof entry !== "string")) {
            const form = new FormData();
            form.append("prompt", prompt);
            if (model !== undefined) form.append("model", model);
            for (const entry of images) form.append("image", entry);
            body = form;
            // Let fetch set the multipart boundary.
            headers = this.getHeaders();
        } else {
            // JSON edits use a single URL or an array of { image_url } objects.
            body = JSON.stringify({
                prompt,
                model,
                image: Array.isArray(image)
                    ? image.map((image_url) => ({ image_url }))
                    : image || undefined,
            });
            headers = this.getHeaders("application/json");
        }

        const json = await fetchWithTimeout(
            `${this.baseUrl}/v1/images/edits`,
            { method: "POST", headers, body },
            this.imageTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                return (await response.json()) as { data: ImageItem[] };
            },
        );

        const item = json?.data?.[0];
        if (!item) {
            throw new PollinationsError(
                "No image data in response",
                "NO_IMAGE",
                500,
            );
        }

        return this.resolveImageItem(
            item,
            options.signal,
            "Unexpected response format from image edit",
        );
    }

    // ============================================================================
    // Image Generation (OpenAI-compatible POST /v1/images/generations)
    // ============================================================================

    /**
     * Generate an image via the OpenAI-compatible POST endpoint.
     * Supports both `url` / `b64_json` response formats.
     *
     * @example
     * ```ts
     * // Single image, size string (OpenAI style)
     * const img = await pollinations.imageGenerate('A cute robot', {
     *   size: '1024x1024',
     *   model: 'black-forest-labs/flux.1-schnell',
     * });
     * ```
     */
    async imageGenerate(
        prompt: string,
        options: ImageGenerateV1Options = {},
    ): Promise<ImageResponse> {
        if (!prompt || typeof prompt !== "string") {
            throw new PollinationsError(
                "Prompt is required and must be a string",
                "INVALID_INPUT",
                400,
            );
        }

        // Resolve size: prefer explicit `size`, otherwise compose from width/height
        let size = options.size;
        if (!size && options.width && options.height) {
            size = `${options.width}x${options.height}`;
        }

        const body: Record<string, unknown> = {
            prompt,
            model: options.model,
        };
        if (size) body.size = size;
        if (options.responseFormat)
            body.response_format = options.responseFormat;
        if (options.reasoning !== undefined) body.reasoning = options.reasoning;
        if (options.seed !== undefined) body.seed = options.seed;
        if (options.quality) body.quality = options.quality;

        const json = await fetchWithTimeout(
            `${this.baseUrl}/v1/images/generations`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(body),
            },
            this.imageTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                return (await response.json()) as { data: ImageItem[] };
            },
        );

        const [item] = json?.data || [];
        if (!item) {
            throw new PollinationsError(
                "No image data in response",
                "NO_IMAGE",
                500,
            );
        }

        return this.resolveImageItem(item, options.signal);
    }

    /** Fetch-or-decode a single OpenAI-style image item into an ImageResponse */
    private async resolveImageItem(
        item: ImageItem,
        signal?: AbortSignal,
        invalidResponseMessage = "Unexpected image item shape in response",
    ): Promise<ImageResponse> {
        if (item.url) {
            const url = item.url;
            return fetchWithTimeout(
                url,
                {},
                this.imageTimeout,
                signal,
                async (imgResponse) => {
                    if (!imgResponse.ok) {
                        await this.handleErrorResponse(imgResponse);
                    }
                    const buffer = await imgResponse.arrayBuffer();
                    const contentType =
                        imgResponse.headers.get("content-type") || "image/png";
                    return { buffer, contentType, url };
                },
            );
        }
        if (item.b64_json) {
            const binary = atob(item.b64_json);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) {
                bytes[i] = binary.charCodeAt(i);
            }
            return {
                buffer: bytes.buffer as ArrayBuffer,
                contentType: item.media_type || "image/png",
                url: "",
            };
        }
        throw new PollinationsError(
            invalidResponseMessage,
            "INVALID_RESPONSE",
            500,
        );
    }

    // ============================================================================
    // Video Generation
    // ============================================================================

    /** Build video URL with all params (internal use) */
    private buildVideoUrl(
        prompt: string,
        options: VideoGenerateOptions = {},
    ): string {
        return this.buildMediaUrl("video", prompt, {
            model: options.model,
            duration: options.duration,
            aspectRatio: options.aspectRatio,
            resolution: options.resolution,
            seed: options.seed,
            audio: options.audio,
            image: options.referenceImage,
            reference_images: options.referenceImages,
            reference_videos: options.referenceVideos,
            reference_audios: options.referenceAudios,
            safe: options.safe,
        });
    }

    /**
     * Generate a video URL from a text prompt.
     * Returns the stored media enclosure URL for sharing.
     * Throws NO_VIDEO_URL if the response has no enclosure URL.
     *
     * @example
     * ```ts
     * const url = await pollinations.videoUrl('A cat playing piano', { model: 'google/veo-3.1-fast', duration: 4 });
     * ```
     */
    async videoUrl(
        prompt: string,
        options: VideoGenerateOptions = {},
    ): Promise<string> {
        return this.fetchMediaUrl(
            prompt,
            () => this.buildVideoUrl(prompt, options),
            this.videoTimeout,
            options.signal,
            "Video",
        );
    }

    /**
     * Generate a video and return it as binary data.
     * Note: Video generation can take several minutes - timeout is set to 20 minutes.
     *
     * @example
     * ```ts
     * const { buffer } = await pollinations.video('A dog running in a field', { duration: 6 });
     * ```
     */
    async video(
        prompt: string,
        options: VideoGenerateOptions = {},
    ): Promise<VideoResponse> {
        return this.fetchMedia(
            prompt,
            () => this.buildVideoUrl(prompt, options),
            this.videoTimeout,
            options.signal,
            async (response, storedUrl) => {
                const buffer = await response.arrayBuffer();
                const contentType =
                    response.headers.get("content-type") || "video/mp4";
                return { buffer, contentType, url: storedUrl };
            },
        );
    }

    private buildModel3dUrl(
        prompt: string,
        options: Model3dGenerateOptions,
    ): string {
        return this.buildMediaUrl("3d", prompt, {
            model: options.model,
            image: options.referenceImage,
            resolution: options.resolution,
            seed: options.seed,
            safe: options.safe,
        });
    }

    async model3d(
        prompt: string,
        options: Model3dGenerateOptions = {},
    ): Promise<Model3dResponse> {
        const url = this.buildModel3dUrl(prompt, options);
        return fetchWithTimeout(
            url,
            { headers: this.getHeaders() },
            this.videoTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                return {
                    buffer: await response.arrayBuffer(),
                    contentType:
                        response.headers.get("content-type") ||
                        "model/gltf-binary",
                    url:
                        response.headers
                            .get("link")
                            ?.match(/<([^>]+)>;\s*rel="enclosure"/)?.[1] ?? url,
                };
            },
        );
    }

    // ============================================================================
    // Asynchronous Media Jobs
    // ============================================================================

    /** Submit a media request without waiting for the provider to finish. */
    private async submitMedia(
        url: string,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<MediaJobSubmission> {
        return fetchWithTimeout(
            url,
            { headers: { ...this.getHeaders(), Prefer: "respond-async" } },
            timeoutMs,
            signal,
            async (response) => {
                if (response.status === 202) {
                    // An empty or non-JSON body is the same malformed
                    // envelope as a null one: let the typed check below
                    // reject it instead of leaking a SyntaxError.
                    let job: Record<string, unknown> | null = null;
                    try {
                        job = (await response.json()) as Record<
                            string,
                            unknown
                        >;
                    } catch {
                        job = null;
                    }
                    if (
                        typeof job?.id !== "string" ||
                        !/^[0-9a-f]{64}$/.test(job.id) ||
                        (job.status !== "pending" &&
                            job.status !== "succeeded") ||
                        typeof job.status_url !== "string"
                    ) {
                        throw new PollinationsError(
                            "Invalid media job response",
                            "INVALID_RESPONSE",
                            502,
                        );
                    }
                    return job as MediaJobSubmission;
                }
                if (!response.ok) await this.handleErrorResponse(response);
                // The server may ignore Prefer when the media is already cached.
                return {
                    status: "succeeded",
                    result: {
                        buffer: await response.arrayBuffer(),
                        contentType:
                            response.headers.get("content-type") ||
                            "application/octet-stream",
                    },
                };
            },
        );
    }

    async imageAsync(
        prompt: string,
        options: ImageGenerateOptions = {},
    ): Promise<MediaJobSubmission> {
        return this.submitMedia(
            this.buildImageUrl(prompt, options),
            this.imageTimeout,
            options.signal,
        );
    }

    async videoAsync(
        prompt: string,
        options: VideoGenerateOptions = {},
    ): Promise<MediaJobSubmission> {
        return this.submitMedia(
            this.buildVideoUrl(prompt, options),
            this.videoTimeout,
            options.signal,
        );
    }

    async audioAsync(
        text: string,
        options: AudioGenerateOptions = {},
    ): Promise<MediaJobSubmission> {
        return this.submitMedia(
            this.buildAudioUrl(text, options),
            this.textTimeout,
            options.signal,
        );
    }

    async model3dAsync(
        prompt: string,
        options: Model3dGenerateOptions = {},
    ): Promise<MediaJobSubmission> {
        return this.submitMedia(
            this.buildModel3dUrl(prompt, options),
            this.videoTimeout,
            options.signal,
        );
    }

    private jobPath(id: string): string {
        if (!/^[0-9a-f]{64}$/.test(id)) {
            throw new PollinationsError(
                "Invalid media job id",
                "INVALID_INPUT",
                400,
            );
        }
        return `${this.baseUrl}/v1/jobs/${id}`;
    }

    /** Poll a submitted job until its status is succeeded or failed. */
    async job(
        id: string,
        options: RequestOptions = {},
    ): Promise<MediaJobStatus> {
        return this.getJson<MediaJobStatus>(this.jobPath(id), options.signal);
    }

    /** Download the completed result; rejects with 409 while still pending. */
    async jobResult(
        id: string,
        options: RequestOptions = {},
    ): Promise<MediaJobResult> {
        return fetchWithTimeout(
            `${this.jobPath(id)}/result`,
            { headers: this.getHeaders() },
            this.videoTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                return {
                    buffer: await response.arrayBuffer(),
                    contentType:
                        response.headers.get("content-type") ||
                        "application/octet-stream",
                };
            },
        );
    }

    // ============================================================================
    // Text Generation
    // ============================================================================

    /**
     * Generate text from a prompt.
     *
     * @example
     * ```ts
     * const text = await pollinations.text('Write a haiku about coding');
     * console.log(text);
     * ```
     */
    async text(
        prompt: string,
        options: TextGenerateOptions = {},
    ): Promise<string> {
        const request = buildTextRequest(prompt, options);
        const response = await this.chat(request.messages, request.options);
        const message = response.choices[0]?.message;
        return message?.content || message?.refusal || "";
    }

    /**
     * Generate text with streaming response.
     *
     * @example
     * ```ts
     * for await (const chunk of pollinations.textStream('Tell me a story')) {
     *   process.stdout.write(chunk);
     * }
     * ```
     */
    async *textStream(
        prompt: string,
        options: Omit<TextGenerateOptions, "stream"> = {},
    ): AsyncGenerator<string> {
        const request = buildTextRequest(prompt, options);
        const chunks = this.chatStream(request.messages, request.options);
        for await (const chunk of chunks) {
            const delta = chunk.choices[0]?.delta;
            if (delta?.content) yield delta.content;
            if (delta?.refusal) yield delta.refusal;
        }
    }

    // ============================================================================
    // Chat Completions (OpenAI-compatible)
    // ============================================================================

    private warnReasoning(
        tokens: number,
        option: "maxTokens" | "maxOutputTokens",
    ) {
        const setting =
            option === "maxTokens"
                ? 'reasoningEffort: "none" in Chat'
                : 'reasoning: { effort: "none" }';
        const message = `The model used reasoning tokens and reached the output limit before answering. Raising ${option} can cost more. For simple tasks, try ${setting} where supported to save tokens. This can reduce accuracy.`;
        if (this.onWarning) {
            // Diagnostics must never turn a billed response into a retry.
            try {
                void Promise.resolve(
                    this.onWarning({
                        code: "reasoning_exhausted",
                        message,
                        reasoningTokens: tokens,
                    }),
                ).catch(() => {});
            } catch {}
        } else if (!this.warnedAboutReasoning) {
            this.warnedAboutReasoning = true;
            console.warn(message);
        }
    }

    private checkResponseBudget(
        options: ResponsesOptions,
        result: ResponsesResult,
    ) {
        if (
            result.status !== "incomplete" ||
            result.incomplete_details?.reason !== "max_output_tokens" ||
            options.reasoning?.effort === "none" ||
            options.signal?.aborted ||
            result.error ||
            !Array.isArray(result.output) ||
            !result.output.every((item) => item?.type === "reasoning")
        )
            return;
        const tokens = result.usage?.output_tokens_details?.reasoning_tokens;
        if (
            usedBudget(
                tokens,
                result.usage?.output_tokens,
                options.maxOutputTokens,
            )
        )
            this.warnReasoning(tokens, "maxOutputTokens");
    }

    // Observe the public Chat protocol without buffering any content or traces.
    private reasoningWarning(options: ChatOptions) {
        if (
            options.reasoningEffort === "none" ||
            (!this.onWarning && this.warnedAboutReasoning)
        )
            return;
        let finished = false;
        let excluded = false;
        let usage: ChatResponse["usage"];
        return {
            observe: (event: ChatResponse | ChatStreamChunk) => {
                if (excluded) return;
                if (event.usage?.completion_tokens != null) usage = event.usage;
                if (
                    !Array.isArray(event.choices) ||
                    ("citations" in event && event.citations?.length)
                ) {
                    excluded = true;
                    return;
                }
                for (const choice of event.choices) {
                    if (
                        !choice ||
                        typeof choice !== "object" ||
                        (choice.index ?? 0) !== 0 ||
                        (choice.finish_reason &&
                            choice.finish_reason !== "length")
                    ) {
                        excluded = true;
                        return;
                    }
                    const m =
                        "message" in choice ? choice.message : choice.delta;
                    if (
                        (typeof m?.content === "string"
                            ? m.content.trim()
                            : m?.content) ||
                        m?.refusal ||
                        m?.tool_calls?.length ||
                        (m &&
                            typeof m === "object" &&
                            (("function_call" in m && m.function_call) ||
                                ("audio" in m && m.audio)))
                    ) {
                        excluded = true;
                        return;
                    }
                    if (choice.finish_reason === "length") finished = true;
                }
            },
            done: () => {
                if (excluded || !finished || options.signal?.aborted) return;
                const tokens =
                    usage?.completion_tokens_details?.reasoning_tokens ??
                    usage?.reasoning_tokens;
                if (
                    usedBudget(
                        tokens,
                        usage?.completion_tokens,
                        options.maxTokens,
                    )
                )
                    this.warnReasoning(tokens, "maxTokens");
            },
        };
    }

    /** Build the shared chat-completions request body. */
    private buildChatBody(
        messages: Message[],
        options: Omit<ChatOptions, "stream">,
        stream: boolean,
    ): Record<string, unknown> {
        // Router agents read overrides from `metadata`, where `text` is `model`.
        const { text, ...routing } = options.routing ?? {};
        return this.stripUndefined({
            messages,
            model: options.model,
            metadata: options.routing && {
                ...(text !== undefined && { model: text }),
                ...routing,
            },
            temperature: options.temperature,
            top_p: options.topP,
            max_tokens: options.maxTokens,
            frequency_penalty: options.frequencyPenalty,
            presence_penalty: options.presencePenalty,
            repetition_penalty: options.repetitionPenalty,
            stop: options.stop,
            seed: options.seed,
            safe: options.safe,
            stream,
            stream_options: options.streamOptions,
            response_format: options.responseFormat,
            tools: options.tools,
            tool_choice: options.toolChoice,
            parallel_tool_calls: options.parallelToolCalls,
            reasoning_effort: options.reasoningEffort,
            modalities: options.modalities,
            audio: options.audio,
            user: options.user,
            logit_bias: options.logitBias,
            logprobs: options.logprobs,
            top_logprobs: options.topLogprobs,
            functions: options.functions,
            function_call: options.functionCall,
        });
    }

    /**
     * Create a chat completion (OpenAI-compatible).
     *
     * @example
     * ```ts
     * const response = await pollinations.chat([
     *   { role: 'user', content: 'What is the capital of France?' }
     * ]);
     * console.log(response.choices[0].message.content);
     * ```
     */
    async chat(
        messages: Message[],
        options: ChatOptions = {},
    ): Promise<ChatResponse> {
        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            throw new PollinationsError(
                "Messages array is required and cannot be empty",
                "INVALID_INPUT",
                400,
            );
        }

        const body = this.buildChatBody(messages, options, false);
        return fetchWithTimeout(
            `${this.baseUrl}/v1/chat/completions`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(body),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                const data = (await response.json()) as ChatResponse;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid chat completion response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                const error = chatCompletionError(data);
                if (error) throw error;
                const warning = this.reasoningWarning(options);
                warning?.observe(data);
                warning?.done();
                return data;
            },
        );
    }

    /**
     * Create a streaming chat completion.
     *
     * @example
     * ```ts
     * for await (const chunk of pollinations.chatStream([
     *   { role: 'user', content: 'Write a poem' }
     * ])) {
     *   const content = chunk.choices[0]?.delta?.content;
     *   if (content) process.stdout.write(content);
     * }
     * ```
     */
    async *chatStream(
        messages: Message[],
        options: Omit<ChatOptions, "stream"> = {},
    ): AsyncGenerator<ChatStreamChunk> {
        if (!messages || !Array.isArray(messages) || messages.length === 0) {
            throw new PollinationsError(
                "Messages array is required and cannot be empty",
                "INVALID_INPUT",
                400,
            );
        }

        const body = this.buildChatBody(messages, options, true);
        const warning = this.reasoningWarning(options);
        let completed = false;
        for await (const data of this.streamEvents(
            "/v1/chat/completions",
            body,
            options.signal,
        )) {
            if (data.trim() === "[DONE]") {
                warning?.done();
                return;
            }
            const chunk = parseChatStreamData(data);
            warning?.observe(chunk);
            completed ||= chunk.choices.some((c) => c.finish_reason);
            yield chunk;
        }
        if (!completed) {
            throw new PollinationsError(
                "Chat completion stream closed before completion",
                "INCOMPLETE_STREAM",
                502,
            );
        }
    }

    /** POST a streaming request and yield the data of each SSE event. */
    private async *streamEvents(
        path: string,
        body: unknown,
        signal?: AbortSignal,
    ): AsyncGenerator<string> {
        const response = await fetchWithTimeout(
            `${this.baseUrl}${path}`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(body),
            },
            this.textTimeout,
            signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }
                // Streaming owns body cancellation; this timeout covers headers only.
                return response;
            },
        );

        const reader = response.body?.getReader();
        if (!reader) {
            throw new PollinationsError("No response body", "NO_BODY", 500);
        }

        const decoder = new TextDecoder();
        let events: string[] = [];
        const parser = createParser({
            onEvent: ({ data }) => events.push(data),
        });
        const cancelReader = () => {
            void reader.cancel().catch(() => undefined);
        };
        signal?.addEventListener("abort", cancelReader, { once: true });

        try {
            signal?.throwIfAborted();
            while (true) {
                const { done, value } = await reader.read();
                signal?.throwIfAborted();
                parser.feed(decoder.decode(value, { stream: !done }));
                for (const data of events) {
                    signal?.throwIfAborted();
                    if (data) yield data;
                }
                events = [];
                if (done) return;
            }
        } catch (error) {
            if (signal?.aborted) {
                throw new PollinationsError(
                    "Request was cancelled",
                    "CANCELLED",
                    499,
                );
            }
            throw error;
        } finally {
            signal?.removeEventListener("abort", cancelReader);
            // Release the connection on [DONE], early exit, or error.
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    }

    // ============================================================================
    // Responses (OpenAI-compatible, stateless)
    // ============================================================================

    private buildResponsesBody(
        options: ResponsesOptions,
        stream: boolean,
    ): Record<string, unknown> {
        return this.stripUndefined({
            model: options.model,
            input: options.input,
            instructions: options.instructions,
            tools: options.tools,
            tool_choice: options.toolChoice,
            parallel_tool_calls: options.parallelToolCalls,
            reasoning: options.reasoning,
            include: options.include,
            text: options.text,
            max_output_tokens: options.maxOutputTokens,
            temperature: options.temperature,
            top_p: options.topP,
            safe: options.safe,
            stream,
        });
    }

    /**
     * Create a response with the Responses API. The API keeps no state, so send
     * the whole conversation in `input`, including the items in `output`.
     *
     * @example
     * ```ts
     * const { output, usage } = await pollinations.responses({
     *   input: 'What is the capital of France?',
     * });
     * ```
     */
    async responses(options: ResponsesOptions): Promise<ResponsesResult> {
        return fetchWithTimeout(
            `${this.baseUrl}/v1/responses`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(this.buildResponsesBody(options, false)),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                const result = (await response.json()) as ResponsesResult;
                if (result.status === "failed")
                    throw responsesError(result.error);
                this.checkResponseBudget(options, result);
                return result;
            },
        );
    }

    /**
     * Stream a response as native Responses events. The last event,
     * `response.completed` or `response.incomplete`, has the final response and
     * its usage. A failed response throws after its last event.
     *
     * @example
     * ```ts
     * for await (const event of pollinations.responsesStream({ input: 'Hi' })) {
     *   if (event.type === 'response.output_text.delta')
     *     process.stdout.write(event.delta);
     *   if (event.type === 'response.completed' || event.type === 'response.incomplete')
     *     console.log(event.response.status, event.response.usage);
     * }
     * ```
     */
    async *responsesStream(
        options: ResponsesOptions,
    ): AsyncGenerator<ResponsesEvent> {
        let hasOutput = false;
        // Gen sends `error` and then `response.failed` for one failure.
        let failure: PollinationsError | undefined;
        for await (const data of this.streamEvents(
            "/v1/responses",
            this.buildResponsesBody(options, true),
            options.signal,
        )) {
            if (data.trim() === "[DONE]") break;
            const event = parseResponsesEvent(data);
            if (event.type === "error")
                failure = responsesError(event.error ?? event);
            if (event.type === "response.failed")
                failure ??= responsesError(event.response.error);
            if (
                ("item" in event && event.item?.type !== "reasoning") ||
                event.type === "response.output_text.delta" ||
                event.type === "response.function_call_arguments.delta" ||
                event.type === "response.refusal.delta"
            )
                hasOutput = true;
            if (!hasOutput && !failure && event.type === "response.incomplete")
                this.checkResponseBudget(options, event.response);
            yield event;
            if (
                event.type === "response.completed" ||
                event.type === "response.incomplete"
            )
                return;
            if (event.type === "response.failed") break;
        }
        throw (
            failure ??
            new PollinationsError(
                "Responses stream closed before completion",
                "INCOMPLETE_STREAM",
                502,
            )
        );
    }

    // ============================================================================
    // Audio Generation
    // ============================================================================

    private buildAudioUrl(text: string, options: AudioGenerateOptions): string {
        return this.buildMediaUrl("audio", text, {
            voice: options.voice,
            model: options.model,
            duration: options.duration,
            seed: options.seed,
            safe: options.safe,
            response_format: options.responseFormat,
            instrumental: options.instrumental,
            instructions: options.instructions,
            reference_video: options.referenceVideo,
        });
    }

    /**
     * Generate speech audio from text
     *
     * @example
     * ```ts
     * // Text-to-speech
     * const { buffer } = await pollinations.audio('Hello, how are you today?', { voice: 'nova' });
     *
     * // Music generation
     * const { buffer } = await pollinations.audio('upbeat jazz', { model: 'elevenlabs/music-v2', duration: 30 });
     * ```
     */
    async audio(
        text: string,
        options: AudioGenerateOptions = {},
    ): Promise<AudioBinaryResponse> {
        const url = this.buildAudioUrl(text, options);
        return fetchWithTimeout(
            url,
            { headers: this.getHeaders() },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                const buffer = await response.arrayBuffer();
                const contentType =
                    response.headers.get("content-type") || "audio/mpeg";

                return { buffer, contentType };
            },
        );
    }

    /**
     * Generate speech using the OpenAI-compatible TTS endpoint (POST /v1/audio/speech).
     *
     * @example
     * ```ts
     * const { buffer } = await pollinations.audioSpeech('Hello world', { voice: 'nova' });
     * ```
     */
    async audioSpeech(
        text: string,
        options: AudioSpeechOptions = {},
    ): Promise<AudioBinaryResponse> {
        if (!text || typeof text !== "string") {
            throw new PollinationsError(
                "Text is required and must be a string",
                "INVALID_INPUT",
                400,
            );
        }

        const body = {
            input: text,
            voice: options.voice,
            response_format: options.responseFormat,
            model: options.model,
            duration: options.duration,
            seed: options.seed,
            safe: options.safe,
            instrumental: options.instrumental,
            instructions: options.instructions,
            speed: options.speed,
            reference_audio: options.referenceAudio,
            reference_video: options.referenceVideo,
        };

        return fetchWithTimeout(
            `${this.baseUrl}/v1/audio/speech`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(body),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                const buffer = await response.arrayBuffer();
                const contentType =
                    response.headers.get("content-type") || "audio/mpeg";

                return { buffer, contentType };
            },
        );
    }

    async audioSpeechWithTimestamps(
        text: string,
        options: AudioSpeechWithTimestampsOptions = {},
    ): Promise<AudioSpeechWithTimestampsResponse> {
        if (!text || typeof text !== "string") {
            throw new PollinationsError(
                "Text is required and must be a string",
                "INVALID_INPUT",
                400,
            );
        }
        return fetchWithTimeout(
            `${this.baseUrl}/v1/audio/speech/with-timestamps`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify({
                    input: text,
                    model: options.model,
                    voice: options.voice,
                    response_format: options.responseFormat,
                    seed: options.seed,
                }),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                const data =
                    (await response.json()) as AudioSpeechWithTimestampsResponse;
                const alignment = data?.normalized_alignment;
                if (
                    typeof data?.audio_base64 !== "string" ||
                    (alignment != null &&
                        (!Array.isArray(alignment.characters) ||
                            !Array.isArray(
                                alignment.character_start_times_seconds,
                            ) ||
                            !Array.isArray(
                                alignment.character_end_times_seconds,
                            ) ||
                            alignment.characters.length !==
                                alignment.character_start_times_seconds
                                    .length ||
                            alignment.characters.length !==
                                alignment.character_end_times_seconds.length ||
                            !alignment.characters.every(
                                (c) => typeof c === "string",
                            ) ||
                            !alignment.character_start_times_seconds.every(
                                Number.isFinite,
                            ) ||
                            !alignment.character_end_times_seconds.every(
                                Number.isFinite,
                            )))
                ) {
                    throw new PollinationsError(
                        "Invalid timestamped speech response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                const words: SpeechWordTiming[] = [];
                if (!alignment) return { ...data, words };
                let current: SpeechWordTiming | undefined;
                for (const [i, character] of alignment.characters.entries()) {
                    if (/\s/u.test(character)) {
                        current = undefined;
                    } else {
                        const start =
                            alignment.character_start_times_seconds[i];
                        const end = alignment.character_end_times_seconds[i];
                        if (current) {
                            current.word += character;
                            current.end = end;
                        } else {
                            current = { word: character, start, end };
                            words.push(current);
                        }
                    }
                }
                return { ...data, words };
            },
        );
    }

    /** Transform uploaded audio, or isolate speech from audio/video. */
    async audioTransform(
        audio: Blob,
        options: AudioTransformOptions,
    ): Promise<AudioBinaryResponse> {
        const formData = new FormData();
        formData.append("audio", audio);
        if (options.model) formData.append("model", options.model);
        if (options.operation === "voice-changer") {
            if (options.voice) formData.append("voice", options.voice);
            if (options.responseFormat)
                formData.append("response_format", options.responseFormat);
        }

        return fetchWithTimeout(
            `${this.baseUrl}/v1/audio/${encodeURIComponent(options.operation)}`,
            {
                method: "POST",
                headers: this.getHeaders(),
                body: formData,
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                return {
                    buffer: await response.arrayBuffer(),
                    contentType:
                        response.headers.get("content-type") || "audio/mpeg",
                };
            },
        );
    }

    /** Separate an audio clip into MP3 stems and return the ZIP archive. */
    async separateStems(
        file: Blob,
        options: StemSeparationOptions = {},
    ): Promise<Blob> {
        const body = new FormData();
        body.set("file", file);
        if (options.model) body.set("model", options.model);
        if (options.stemVariationId)
            body.set("stem_variation_id", options.stemVariationId);
        return fetchWithTimeout(
            `${this.baseUrl}/alpha/audio/stem-separation`,
            { method: "POST", headers: this.getHeaders(), body },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                return response.blob();
            },
        );
    }

    // ============================================================================
    // Model Discovery
    // ============================================================================

    /**
     * Get available models, or only one kind of them
     *
     * @example
     * ```ts
     * const all = await pollinations.models();
     * const video = await pollinations.models("video");
     * ```
     */
    async models(kind?: ModelKind): Promise<ModelInfo[]> {
        const path = kind ? `/${encodeURIComponent(kind)}/models` : "/models";
        return this.getJson<ModelInfo[]>(`${this.baseUrl}${path}`);
    }

    async modelStatus(
        options: ModelStatusOptions = {},
    ): Promise<ModelStatusResponse> {
        const query = this.buildQueryParams({
            traffic: options.traffic,
            minutes: options.minutes,
        });
        return this.getJson<ModelStatusResponse>(
            `${this.baseUrl}/models/status${query ? `?${query}` : ""}`,
            options.signal,
        );
    }

    // ============================================================================
    // Speech-to-Text (Transcription)
    // ============================================================================

    /**
     * Transcribe audio to text
     *
     * @example
     * ```ts
     * // From a file (Node.js)
     * import fs from 'fs';
     * const file = fs.readFileSync('speech.mp3');
     * const audioBuffer = Uint8Array.from(file).buffer;
     * const result = await pollinations.transcribe(audioBuffer, { model: 'openai/whisper-large-v3' });
     * console.log(result.text);
     *
     * // From a Blob (browser)
     * const result = await pollinations.transcribe(audioBlob);
     * ```
     */
    async transcribe(
        audio: ArrayBuffer | Blob,
        options: TranscribeOptions & { responseFormat: "diarized_json" },
    ): Promise<TranscriptionDiarizedResponse>;
    async transcribe(
        audio: ArrayBuffer | Blob,
        options: TranscribeOptions & { responseFormat: "verbose_json" },
    ): Promise<TranscriptionVerboseResponse>;
    async transcribe(
        audio: ArrayBuffer | Blob,
        options?: TranscribeOptions,
    ): Promise<TranscriptionResponse>;
    async transcribe(
        audio: ArrayBuffer | Blob,
        options: TranscribeOptions = {},
    ): Promise<TranscriptionResponse> {
        const formData = new FormData();

        // Convert ArrayBuffer to Blob if needed
        const blob =
            audio instanceof Blob
                ? audio
                : new Blob([audio], { type: "audio/mpeg" });

        // Some providers read the format from the extension. Keep File names,
        // and derive unnamed Blob extensions from the MIME essence.
        const mime = blob.type.split(";")[0].trim();
        const subtype = mime.startsWith("audio/")
            ? mime.slice(6).replace(/^x-/, "")
            : "";
        const extension = subtype === "mpeg" ? "mp3" : subtype || "mp3";
        formData.append(
            "file",
            blob,
            (blob as Partial<File>).name || `audio.${extension}`,
        );
        if (options.model) formData.append("model", options.model);

        if (options.language) formData.append("language", options.language);
        if (options.responseFormat)
            formData.append("response_format", options.responseFormat);
        if (options.prompt) formData.append("prompt", options.prompt);
        if (options.temperature !== undefined)
            formData.append("temperature", String(options.temperature));
        if (options.speakersExpected !== undefined)
            formData.append(
                "speakers_expected",
                String(options.speakersExpected),
            );

        const headers = this.getHeaders();
        // Don't set Content-Type - fetch sets it with boundary for FormData

        return fetchWithTimeout(
            `${this.baseUrl}/v1/audio/transcriptions`,
            {
                method: "POST",
                headers,
                body: formData,
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                if (
                    options.responseFormat === "text" ||
                    options.responseFormat === "srt" ||
                    options.responseFormat === "vtt"
                ) {
                    const text = await response.text();
                    return { text };
                }

                const data = (await response.json()) as TranscriptionResponse;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid transcription response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                return data;
            },
        );
    }

    // ============================================================================
    // Embeddings (OpenAI-compatible)
    // ============================================================================

    /**
     * Generate vector embeddings (OpenAI-compatible).
     *
     * Accepts a text, a batch of texts, or multimodal content parts
     * (text, image_url, input_audio, video_url) for multimodal models.
     *
     * @example
     * ```ts
     * const { data } = await pollinations.embeddings('Hello world');
     * console.log(data[0].embedding);
     * ```
     */
    async embeddings(
        input: EmbeddingInput,
        options: EmbeddingsOptions = {},
    ): Promise<EmbeddingsResponse> {
        if (!input || (Array.isArray(input) && input.length === 0)) {
            throw new PollinationsError(
                "Input is required and cannot be empty",
                "INVALID_INPUT",
                400,
            );
        }

        const body = this.stripUndefined({
            model: options.model,
            input,
            dimensions: options.dimensions,
            encoding_format: options.encodingFormat,
            task_type: options.taskType,
            input_type: options.inputType,
        });

        return fetchWithTimeout(
            `${this.baseUrl}/v1/embeddings`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(body),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                const data = (await response.json()) as EmbeddingsResponse;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid embeddings response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                return data;
            },
        );
    }

    // ============================================================================
    // Decisions (TypeSafe / Jev)
    // ============================================================================

    /**
     * Request typed decisions using TypeSafe / Jev models (POST /alpha/decisions).
     *
     * @example
     * ```ts
     * const result = await pollinations.decision({
     *   state: "My payouts have been failing for 3 days.",
     *   questions: {
     *     is_urgent: { type: "noul", instructions: "Does this convey urgency?" }
     *   }
     * });
     * console.log(result.answers.is_urgent.noul);
     * ```
     */
    async decision({
        state,
        questions,
        model,
        signal,
    }: DecisionOptions): Promise<DecisionResponse> {
        return fetchWithTimeout(
            `${this.baseUrl}/alpha/decisions`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify({ state, questions, model }),
            },
            this.textTimeout,
            signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }
                const data = (await response.json()) as DecisionResponse;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid decision response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                return data;
            },
        );
    }

    // ============================================================================
    // Media Upload
    // ============================================================================

    /**
     * Upload media (image, audio, video) and get a public URL
     *
     * @example
     * ```ts
     * // Upload from ArrayBuffer
     * const result = await pollinations.upload(imageBuffer, {
     *   contentType: 'image/jpeg',
     *   tags: ['cats'],
     * });
     * console.log(result.url); // https://media.pollinations.ai/abc123...
     *
     * // Upload from Blob (browser)
     * const result = await pollinations.upload(file);
     * ```
     */
    async upload(
        data: ArrayBuffer | Blob,
        options: UploadOptions = {},
    ): Promise<UploadResponse> {
        const formData = new FormData();

        const blob =
            data instanceof Blob
                ? data
                : new Blob([data], {
                      type: options.contentType || "application/octet-stream",
                  });

        // The media service detects the type from the filename when the part
        // has none, so a File keeps its own name.
        formData.append(
            "file",
            options.contentType && blob.type !== options.contentType
                ? blob.slice(0, blob.size, options.contentType)
                : blob,
            options.name || (blob as Partial<File>).name || "upload",
        );
        if (options.tags?.length) {
            formData.append("tags", options.tags.join(","));
        }

        const headers = this.getHeaders();

        return fetchWithTimeout(
            `https://media.pollinations.ai/upload`,
            {
                method: "POST",
                headers,
                body: formData,
            },
            this.imageTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) {
                    await this.handleErrorResponse(response);
                }

                const data = (await response.json()) as UploadResponse;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid upload response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                return data;
            },
        );
    }

    // ============================================================================
    // BYOP (Pollinations Pay)
    // ============================================================================

    /**
     * Build a BYOP authorization URL.
     * Redirect users here to grant your app access to their balance.
     *
     * @example
     * ```ts
     * const url = pollinations.authorizeUrl({
     *   redirectUrl: 'https://myapp.com/callback',
     *   models: ['black-forest-labs/flux.1-schnell', 'openai/gpt-5.4-nano'],
     *   budget: 10,
     *   permissions: ['profile', 'usage'],
     * });
     * // Redirect user to this URL
     * ```
     *
     * Omit `budget` for the default cap.
     */
    static authorizeUrl(options: AuthorizeOptions): string {
        const params = new URLSearchParams();
        params.set("redirect_uri", options.redirectUrl);

        if (options.appKey) params.set("client_id", options.appKey);
        if (options.state) params.set("state", options.state);
        if (options.models?.length)
            params.set("models", options.models.join(","));
        if (options.budget !== undefined)
            params.set("budget", String(options.budget));
        if (options.expiry !== undefined)
            params.set("expiry", String(options.expiry));
        if (options.permissions?.length)
            params.set("scope", options.permissions.join(" "));

        const authBase = (options.authBaseUrl ?? AUTH_BASE_URL).replace(
            /\/$/,
            "",
        );
        return `${authBase}/authorize?${params.toString()}`;
    }

    authorizeUrl(options: AuthorizeOptions): string {
        return Pollinations.authorizeUrl(options);
    }

    // ============================================================================
    // Device Flow (OAuth) — headless / CLI authentication
    // ============================================================================

    /**
     * Start an OAuth device-code flow for headless or CLI authentication.
     *
     * Returns a handle immediately containing a short `userCode` and a
     * `verificationUri` the user opens in their browser. Call `poll()` to
     * block until the user approves (or rejects / the code expires) — it
     * resolves to the access token.
     *
     * Static: does NOT require an existing SDK instance or API key. Use
     * the returned access token to construct a `Pollinations` client.
     *
     * @example
     * ```ts
     * const auth = await Pollinations.authorizeDevice();
     * console.log(`Visit ${auth.verificationUri} and enter: ${auth.userCode}`);
     * const accessToken = await auth.poll();
     * const client = new Pollinations({ apiKey: accessToken });
     * ```
     */
    static async authorizeDevice(
        options: AuthorizeDeviceOptions = {},
    ): Promise<DeviceAuthorization> {
        const clientId = options.clientId || DEVICE_FLOW_CLIENT_ID;
        const scope = options.scope || DEVICE_FLOW_DEFAULT_SCOPE;
        const authBase = (options.authBaseUrl ?? AUTH_BASE_URL).replace(
            /\/$/,
            "",
        );

        const response = await fetch(`${authBase}/api/device/code`, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
                client_id: clientId,
                scope,
            }).toString(),
            signal: options.signal,
        });

        if (!response.ok) {
            const text = await response.text().catch(() => "");
            throw new PollinationsError(
                `Failed to start device flow: ${response.status} ${text}`,
                "DEVICE_FLOW_START_FAILED",
                response.status,
            );
        }

        const code = ((await response.json()) ?? {}) as DeviceCodeResponse;
        if (!Number.isFinite(code.expires_in) || code.expires_in <= 0) {
            throw new PollinationsError(
                "Device code response missing or invalid expires_in",
                "DEVICE_FLOW_INVALID_RESPONSE",
                502,
            );
        }
        if (!Number.isFinite(code.interval) || code.interval <= 0) {
            // RFC 8628 default polling interval is 5 seconds
            code.interval = 5;
        }
        const expiresAt = new Date(Date.now() + code.expires_in * 1000);
        let pollMs = Math.max(code.interval, 5) * 1000;

        const cancelled = () =>
            new PollinationsError(
                "Device authorization cancelled",
                "CANCELLED",
                499,
            );
        const expired = () =>
            new PollinationsError(
                "Device code expired. Call Pollinations.authorizeDevice() again.",
                "EXPIRED_TOKEN",
                400,
            );
        const poll = async (): Promise<string> => {
            while (true) {
                if (options.signal?.aborted) throw cancelled();
                const remaining = expiresAt.getTime() - Date.now();
                if (!(remaining > 0)) throw expired();
                await sleep(Math.min(pollMs, remaining), options.signal).catch(
                    () => {
                        throw cancelled();
                    },
                );
                if (options.signal?.aborted) throw cancelled();
                if (Date.now() >= expiresAt.getTime()) throw expired();

                const { tokenRes, body } = await fetchWithTimeout(
                    `${authBase}/api/oauth/token`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/x-www-form-urlencoded",
                        },
                        body: new URLSearchParams({
                            grant_type:
                                "urn:ietf:params:oauth:grant-type:device_code",
                            device_code: code.device_code,
                            client_id: clientId,
                        }).toString(),
                    },
                    DEFAULT_TIMEOUT,
                    options.signal,
                    async (tokenRes) => ({
                        tokenRes,
                        body: (await tokenRes
                            .json()
                            .catch(() => ({}))) as DeviceTokenResponse,
                    }),
                ).catch((error) => {
                    if (options.signal?.aborted) throw cancelled();
                    if (Date.now() >= expiresAt.getTime()) throw expired();
                    throw error;
                });
                if (options.signal?.aborted) throw cancelled();
                // Expiry stops new polls, not successful in-flight responses.
                if (tokenRes.ok && body.access_token) {
                    return body.access_token;
                }
                if (Date.now() >= expiresAt.getTime()) throw expired();
                if (body.error === "authorization_pending") {
                    continue;
                }
                if (body.error === "slow_down") {
                    // RFC 8628 §3.5: back off by 5s on slow_down
                    pollMs += 5000;
                    continue;
                }
                throw new PollinationsError(
                    body.error_description ||
                        body.error ||
                        "Device flow failed",
                    body.error || "DEVICE_FLOW_ERROR",
                    tokenRes.status,
                );
            }
        };

        return {
            userCode: code.user_code,
            verificationUri: code.verification_uri_complete,
            expiresAt,
            poll,
        };
    }

    /**
     * Get the authenticated user's identity via GET /api/device/userinfo.
     * Uses the API key on this client instance.
     *
     * @example
     * ```ts
     * const user = await pollinations.userInfo();
     * console.log(user.name, user.preferred_username);
     * ```
     */
    async userInfo(options: RequestOptions = {}): Promise<UserInfo> {
        return this.getJson<UserInfo>(
            `${AUTH_BASE_URL}/api/device/userinfo`,
            options.signal,
        );
    }

    // ============================================================================
    // Account
    // ============================================================================

    /**
     * Get user profile information
     *
     * @example
     * ```ts
     * const profile = await pollinations.accountProfile();
     * console.log(profile.githubUsername);
     * ```
     */
    async accountProfile(): Promise<AccountProfile> {
        return this.getJson<AccountProfile>(`${this.baseUrl}/account/profile`);
    }

    /**
     * Get the account balance, in US dollars
     *
     * @example
     * ```ts
     * const { balance } = await pollinations.accountBalance();
     * console.log(`Balance: $${balance}`);
     * ```
     */
    async accountBalance(): Promise<AccountBalance> {
        return this.getJson<AccountBalance>(`${this.baseUrl}/account/balance`);
    }

    /**
     * Get quest catalog with the authenticated account's status
     *
     * @example
     * ```ts
     * const { quests } = await pollinations.accountQuests();
     * quests.forEach(q => console.log(q.title, q.status));
     * ```
     */
    async accountQuests(): Promise<AccountQuestsResponse> {
        return this.getJson<AccountQuestsResponse>(
            `${this.baseUrl}/account/quests`,
        );
    }

    /**
     * Get usage history
     *
     * @example
     * ```ts
     * const { usage } = await pollinations.accountUsage({ limit: 50 });
     * usage.forEach(r => console.log(r.model, r.cost_usd));
     *
     * // CSV export as text
     * const csv = await pollinations.accountUsage({ format: 'csv' });
     * ```
     */
    async accountUsage(
        options: UsageOptions & { format: "csv" },
    ): Promise<string>;
    async accountUsage(options?: UsageOptions): Promise<UsageResponse>;
    async accountUsage(
        options: UsageOptions = {},
    ): Promise<UsageResponse | string> {
        const params = new URLSearchParams();
        if (options.format) params.set("format", options.format);
        if (options.days) params.set("days", String(options.days));
        if (options.limit) params.set("limit", String(options.limit));
        if (options.before) params.set("before", options.before);
        if (options.before_event_id)
            params.set("before_event_id", options.before_event_id);
        if (options.granularity) params.set("granularity", options.granularity);
        if (options.period) params.set("period", options.period);

        const qs = params.toString();
        const url = `${this.baseUrl}/account/usage${qs ? `?${qs}` : ""}`;

        if (options.format === "csv")
            return this.getJson(url, undefined, (response) => response.text());
        return this.getJson<UsageResponse>(url);
    }

    /**
     * Get daily aggregated usage
     *
     * @example
     * ```ts
     * const { usage } = await pollinations.accountUsageDaily();
     * usage.forEach(r => console.log(r.date, r.requests, r.cost_usd));
     * ```
     */
    async accountUsageDaily(
        options: DailyUsageOptions & { format: "csv" },
    ): Promise<string>;
    async accountUsageDaily(
        options?: DailyUsageOptions,
    ): Promise<DailyUsageResponse>;
    async accountUsageDaily(
        options: DailyUsageOptions = {},
    ): Promise<DailyUsageResponse | string> {
        const params = new URLSearchParams();
        if (options.format) params.set("format", options.format);
        if (options.days) params.set("days", String(options.days));
        if (options.granularity) params.set("granularity", options.granularity);
        if (options.period) params.set("period", options.period);
        if (options.api_key_ids && options.api_key_ids.length > 0)
            params.set("api_key_ids", options.api_key_ids.join(","));

        const qs = params.toString();
        const url = `${this.baseUrl}/account/usage/daily${qs ? `?${qs}` : ""}`;

        if (options.format === "csv")
            return this.getJson(url, undefined, (response) => response.text());
        return this.getJson<DailyUsageResponse>(url);
    }

    /**
     * Validate API key and get key information
     *
     * @example
     * ```ts
     * const keyInfo = await pollinations.validateKey();
     * console.log(keyInfo.valid, keyInfo.type, keyInfo.permissions);
     * ```
     */
    async validateKey(): Promise<KeyInfo> {
        return this.getJson<KeyInfo>(`${this.baseUrl}/account/key`);
    }

    /**
     * Get usage history for the API key used by this client.
     *
     * @example
     * ```ts
     * const { usage } = await pollinations.accountKeyUsage({ limit: 50 });
     * usage.forEach(r => console.log(r.model, r.cost_usd));
     *
     * // CSV export as text
     * const csv = await pollinations.accountKeyUsage({ format: 'csv' });
     * ```
     */
    async accountKeyUsage(
        options: KeyUsageOptions & { format: "csv" },
    ): Promise<string>;
    async accountKeyUsage(options?: KeyUsageOptions): Promise<UsageResponse>;
    async accountKeyUsage(
        options: KeyUsageOptions = {},
    ): Promise<UsageResponse | string> {
        const params = new URLSearchParams();
        if (options.format) params.set("format", options.format);
        if (options.days) params.set("days", String(options.days));
        if (options.limit) params.set("limit", String(options.limit));
        if (options.before) params.set("before", options.before);
        if (options.before_event_id)
            params.set("before_event_id", options.before_event_id);
        if (options.granularity) params.set("granularity", options.granularity);
        if (options.period) params.set("period", options.period);

        const qs = params.toString();
        const url = `${this.baseUrl}/account/key/usage${qs ? `?${qs}` : ""}`;

        if (options.format === "csv")
            return this.getJson(url, undefined, (response) => response.text());
        return this.getJson<UsageResponse>(url);
    }

    /**
     * Get developer earnings from BYOP apps and community models
     *
     * @example
     * ```ts
     * const { daily, perEntity } = await pollinations.accountEarnings({ days: 30 });
     * perEntity.forEach(e => console.log(e.entity_name, e.pollen_earned));
     *
     * // CSV export as text
     * const csv = await pollinations.accountEarnings({ format: 'csv' });
     * ```
     */
    async accountEarnings(
        options: EarningsOptions & { format: "csv" },
    ): Promise<string>;
    async accountEarnings(
        options?: EarningsOptions,
    ): Promise<DeveloperEarningsResponse>;
    async accountEarnings(
        options: EarningsOptions = {},
    ): Promise<DeveloperEarningsResponse | string> {
        const params = new URLSearchParams();
        if (options.format) params.set("format", options.format);
        if (options.days !== undefined)
            params.set("days", String(options.days));
        if (options.granularity) params.set("granularity", options.granularity);
        if (options.period) params.set("period", options.period);

        const qs = params.toString();
        const url = `${this.baseUrl}/account/earnings${qs ? `?${qs}` : ""}`;

        if (options.format === "csv")
            return this.getJson(url, undefined, (response) => response.text());
        return this.getJson<DeveloperEarningsResponse>(url);
    }

    // ============================================================================
    // Account Keys (CRUD)
    // ============================================================================

    /**
     * List all API keys on the authenticated account.
     *
     * @example
     * ```ts
     * const keys = await pollinations.listKeys();
     * keys.forEach(k => console.log(k.name, k.prefix, k.enabled));
     * ```
     */
    async listKeys(options: RequestOptions = {}): Promise<AccountKey[]> {
        const body = await this.getJson<{ data?: AccountKey[] }>(
            `${this.baseUrl}/account/keys`,
            options.signal,
        );
        if (!Array.isArray(body?.data)) {
            throw new PollinationsError(
                "Invalid account key list response",
                "INVALID_RESPONSE",
                502,
            );
        }
        return body.data;
    }

    /**
     * Create a new API key. The returned `key` field is ONLY shown once
     * at creation — store it immediately.
     *
     * @example
     * ```ts
     * const created = await pollinations.createKey({
     *   name: 'my-bot',
     *   type: 'secret',
     *   pollenBudget: 1000,
     *   accountPermissions: ['usage'],
     * });
     * console.log('Save this now — it will not be shown again:', created.key);
     * ```
     */
    async createKey(
        options: CreateKeyOptions & RequestOptions,
    ): Promise<CreatedKey> {
        if (!options.name) {
            throw new PollinationsError(
                "name is required when creating a key",
                "INVALID_INPUT",
                400,
            );
        }

        const body: Record<string, unknown> = {
            name: options.name,
            type: options.type || "secret",
        };
        if (options.expiresIn !== undefined) body.expiresIn = options.expiresIn;
        if (options.allowedModels) body.allowedModels = options.allowedModels;
        if (options.pollenBudget !== undefined)
            body.pollenBudget = options.pollenBudget;
        if (options.accountPermissions)
            body.accountPermissions = options.accountPermissions;
        if (options.questPollenOnly !== undefined)
            body.questPollenOnly = options.questPollenOnly;
        if (options.redirectUris) body.redirectUris = options.redirectUris;
        if (options.earningsEnabled !== undefined)
            body.earningsEnabled = options.earningsEnabled;

        return fetchWithTimeout(
            `${this.baseUrl}/account/keys`,
            {
                method: "POST",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify(body),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                const data = (await response.json()) as CreatedKey;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid create key response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                return data;
            },
        );
    }

    /**
     * List your static sites and the account's site limits.
     * Needs a key with the `machines` account permission.
     *
     * @example
     * ```ts
     * const { data } = await pollinations.listSites();
     * data.forEach(site => console.log(site.url));
     * ```
     */
    async listSites(options: RequestOptions = {}): Promise<SitesResponse> {
        return this.getJson<SitesResponse>(
            `${this.baseUrl}/account/sites`,
            options.signal,
        );
    }

    /**
     * Publish a static site at `https://<name>.pollinations.app`, replacing
     * what was there. Files are sent inline (up to 5 MB per request);
     * `index.html` is required. The first deploy claims the name.
     *
     * @example
     * ```ts
     * const site = await pollinations.deploySite('my-app', [
     *   { file: 'index.html', data: '<h1>Hello</h1>' },
     *   { file: 'logo.png', data: pngBase64, encoding: 'base64' },
     * ]);
     * console.log(site.url); // https://my-app.pollinations.app
     * ```
     */
    async deploySite(
        name: string,
        files: SiteFile[],
        options: RequestOptions = {},
    ): Promise<Site> {
        return fetchWithTimeout(
            `${this.baseUrl}/account/sites/${encodeURIComponent(name)}`,
            {
                method: "PUT",
                headers: this.getHeaders("application/json"),
                body: JSON.stringify({ files }),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                const data = (await response.json()) as Site;
                if (!data || typeof data !== "object" || Array.isArray(data)) {
                    throw new PollinationsError(
                        "Invalid deploy site response",
                        "INVALID_RESPONSE",
                        502,
                    );
                }
                return data;
            },
        );
    }

    /**
     * Take a site offline and free its name.
     *
     * @example
     * ```ts
     * await pollinations.deleteSite('my-app');
     * ```
     */
    async deleteSite(
        name: string,
        options: RequestOptions = {},
    ): Promise<void> {
        return fetchWithTimeout(
            `${this.baseUrl}/account/sites/${encodeURIComponent(name)}`,
            { method: "DELETE", headers: this.getHeaders() },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                // The delete response has a JSON body we ignore; release it so
                // the connection can be reused instead of staying pinned.
                await response.body?.cancel().catch(() => undefined);
            },
        );
    }

    /**
     * Revoke an API key by ID. The id comes from `listKeys()`.
     *
     * @example
     * ```ts
     * await pollinations.revokeKey('key_abc123');
     * ```
     */
    async revokeKey(id: string, options: RequestOptions = {}): Promise<void> {
        if (!id || typeof id !== "string") {
            throw new PollinationsError(
                "Key id is required",
                "INVALID_INPUT",
                400,
            );
        }

        return fetchWithTimeout(
            `${this.baseUrl}/account/keys/${encodeURIComponent(id)}`,
            {
                method: "DELETE",
                headers: this.getHeaders(),
            },
            this.textTimeout,
            options.signal,
            async (response) => {
                if (!response.ok) await this.handleErrorResponse(response);
                // The revoke response has a JSON body we ignore; release it so
                // the connection can be reused instead of staying pinned.
                await response.body?.cancel().catch(() => undefined);
            },
        );
    }
}
