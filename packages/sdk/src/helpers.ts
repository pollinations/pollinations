/**
 * Simple helper functions for quick usage without instantiating a client.
 * Perfect for beginners and simple use cases!
 *
 * @example
 * ```ts
 * import { generateImage, generateText } from '@pollinations/sdk';
 *
 * // Generate an image and save it
 * const image = await generateImage('A cute cat');
 * await image.saveToFile('cat.png');
 *
 * // Generate text
 * const text = await generateText('Write a haiku');
 * ```
 */

import { buildTextRequest, Pollinations } from "./client.js";
import {
    type AudioResponseExt,
    type ChatResponseExt,
    type ImageResponseExt,
    type VideoResponseExt,
    wrapAudioResponse,
    wrapChatResponse,
    wrapImageResponse,
    wrapVideoResponse,
} from "./extras.js";
import type {
    AccountBalance,
    AccountKey,
    AccountProfile,
    AudioGenerateOptions,
    AuthorizeDeviceOptions,
    AuthorizeOptions,
    ChatOptions,
    CreatedKey,
    CreateKeyOptions,
    DailyUsageOptions,
    DailyUsageResponse,
    DecisionOptions,
    DecisionResponse,
    DeviceAuthorization,
    EmbeddingInput,
    EmbeddingsOptions,
    EmbeddingsResponse,
    ImageEditOptions,
    ImageGenerateOptions,
    ImageGenerateV1Options,
    KeyInfo,
    KeyUsageOptions,
    Message,
    ModelInfo,
    ModelKind,
    ModelListOptions,
    ResponsesEvent,
    ResponsesOptions,
    ResponsesResult,
    Site,
    SiteFile,
    SitesResponse,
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
} from "./types.js";

// Default client instance
let defaultClient: Pollinations | null = null;

function getClient(apiKey?: string): Pollinations {
    if (apiKey) {
        return new Pollinations({ apiKey });
    }
    if (!defaultClient) {
        defaultClient = new Pollinations();
    }
    return defaultClient;
}

/**
 * Reset the default client (useful for testing)
 */
export function resetClient(): void {
    defaultClient = null;
}

/**
 * Configure the default client with an API key
 *
 * @example
 * ```ts
 * import { configure } from '@pollinations/sdk';
 * configure({ apiKey: 'your-api-key' });
 * ```
 */
export function configure(options: {
    apiKey?: string;
    baseUrl?: string;
}): void {
    defaultClient = new Pollinations(options);
}

interface WithRaw {
    /** Return full API response instead of just the text (default: false) */
    raw?: boolean;
}

type TextOptionsWithRaw = TextGenerateOptions & WithRaw;

// ============================================================================
// Image Functions
// ============================================================================

/**
 * Get a URL for an image (generates it first, returns keyless URL)
 *
 * @example
 * ```ts
 * const url = await imageUrl('A sunset over mountains');
 * // <img src={url} /> - no API key exposed!
 * ```
 */
export async function imageUrl(
    prompt: string,
    options?: ImageGenerateOptions,
): Promise<string> {
    return getClient().imageUrl(prompt, options);
}

/**
 * Generate an image from a prompt
 *
 * @example
 * ```ts
 * const image = await generateImage('A robot');
 * await image.saveToFile('robot.jpg');
 * ```
 */
export async function generateImage(
    prompt: string,
    options?: ImageGenerateOptions,
): Promise<ImageResponseExt> {
    const response = await getClient().image(prompt, options);
    return wrapImageResponse(response);
}

// ============================================================================
// Image Editing Functions
// ============================================================================

/**
 * Edit an image using a text prompt (OpenAI-compatible endpoint)
 *
 * @example
 * ```ts
 * const result = await editImage('Make the sky purple', {
 *   image: 'https://example.com/photo.jpg',
 * });
 * await result.saveToFile('edited.png');
 * ```
 */
export async function editImage(
    prompt: string,
    options?: ImageEditOptions,
): Promise<ImageResponseExt> {
    const response = await getClient().imageEdit(prompt, options);
    return wrapImageResponse(response);
}

/**
 * Generate an image via the OpenAI-compatible POST /v1/images/generations endpoint.
 *
 * @example
 * ```ts
 * // Single image, OpenAI-style size string
 * const img = await imageGenerate('A robot', { size: '1024x1024' });
 * await img.saveToFile('robot.png');
 * ```
 */
export async function imageGenerate(
    prompt: string,
    options?: ImageGenerateV1Options,
): Promise<ImageResponseExt> {
    return wrapImageResponse(await getClient().imageGenerate(prompt, options));
}

// ============================================================================
// Video Functions
// ============================================================================

/**
 * Get a URL for a video (generates it first, returns keyless URL)
 *
 * @example
 * ```ts
 * const url = await videoUrl('A bird flying', { model: 'google/veo-3.1-fast', duration: 4 });
 * ```
 */
export async function videoUrl(
    prompt: string,
    options?: VideoGenerateOptions,
): Promise<string> {
    return getClient().videoUrl(prompt, options);
}

/**
 * Generate a video from a prompt
 *
 * @example
 * ```ts
 * const video = await generateVideo('A cat stretching', { duration: 4 });
 * await video.saveToFile('cat.mp4');
 * ```
 */
export async function generateVideo(
    prompt: string,
    options?: VideoGenerateOptions,
): Promise<VideoResponseExt> {
    const response = await getClient().video(prompt, options);
    return wrapVideoResponse(response);
}

// ============================================================================
// Text Functions
// ============================================================================

/**
 * Generate text from a prompt
 *
 * @example
 * ```ts
 * const text = await generateText('Write a haiku');
 *
 * // Full API response with raw: true
 * const response = await generateText('Write a haiku', { raw: true });
 * console.log(response.tokens, response.actualModel);
 * ```
 */
export async function generateText(
    prompt: string,
    options: TextGenerateOptions & { raw: true },
): Promise<ChatResponseExt>;
export async function generateText(
    prompt: string,
    options?: TextGenerateOptions & { raw?: false },
): Promise<string>;
export async function generateText(
    prompt: string,
    options?: TextOptionsWithRaw,
): Promise<string | ChatResponseExt>;
export async function generateText(
    prompt: string,
    options?: TextOptionsWithRaw,
): Promise<string | ChatResponseExt> {
    const { raw = false, ...textOptions } = options || {};
    if (raw) {
        const request = buildTextRequest(prompt, textOptions);
        const response = await getClient().chat(
            request.messages,
            request.options,
        );
        return wrapChatResponse(response);
    }
    return getClient().text(prompt, textOptions);
}

/**
 * Generate text with streaming
 *
 * @example
 * ```ts
 * for await (const chunk of generateTextStream('Tell me a story')) {
 *   process.stdout.write(chunk);
 * }
 * ```
 */
export async function* generateTextStream(
    prompt: string,
    options?: Omit<TextGenerateOptions, "stream">,
): AsyncGenerator<string> {
    yield* getClient().textStream(prompt, options);
}

// ============================================================================
// Chat Functions
// ============================================================================

/**
 * Create a chat completion with extended response
 *
 * @example
 * ```ts
 * const response = await chat([{ role: 'user', content: 'Hello!' }]);
 * console.log(response.text);
 * ```
 */
export async function chat(
    messages: Message[],
    options?: ChatOptions,
): Promise<ChatResponseExt> {
    const response = await getClient().chat(messages, options);
    return wrapChatResponse(response);
}

/**
 * Create a streaming chat completion
 *
 * @example
 * ```ts
 * for await (const chunk of chatStream([{ role: 'user', content: 'Write a poem' }])) {
 *   const text = chunk.choices[0]?.delta?.content;
 *   if (text) process.stdout.write(text);
 * }
 * ```
 */
export async function* chatStream(
    messages: Message[],
    options?: Omit<ChatOptions, "stream">,
): AsyncGenerator<import("./types.js").ChatStreamChunk> {
    yield* getClient().chatStream(messages, options);
}

/**
 * Create a response with the stateless Responses API
 *
 * @example
 * ```ts
 * const { output, usage } = await responses({ input: 'Hello!' });
 * ```
 */
export async function responses(
    options: ResponsesOptions,
): Promise<ResponsesResult> {
    return getClient().responses(options);
}

/**
 * Stream a response as native Responses events
 *
 * @example
 * ```ts
 * for await (const event of responsesStream({ input: 'Write a poem' })) {
 *   if (event.type === 'response.output_text.delta') process.stdout.write(event.delta);
 * }
 * ```
 */
export async function* responsesStream(
    options: ResponsesOptions,
): AsyncGenerator<ResponsesEvent> {
    yield* getClient().responsesStream(options);
}

// ============================================================================
// Audio Functions
// ============================================================================

/**
 * Generate audio from text (TTS or music). Returns binary audio with helper methods.
 *
 * @example
 * ```ts
 * // Text-to-speech
 * const audio = await generateAudio('Hello world!', { voice: 'nova' });
 * await audio.saveToFile('speech.mp3');
 *
 * // Music generation
 * const music = await generateAudio('upbeat jazz', { model: 'elevenlabs/music-v2', duration: 30 });
 * await music.saveToFile('jazz.mp3');
 *
 * ```
 */
export async function generateAudio(
    text: string,
    options?: AudioGenerateOptions,
): Promise<AudioResponseExt> {
    const response = await getClient().audio(text, options);
    return wrapAudioResponse(response);
}

// ============================================================================
// Model Discovery Functions
// ============================================================================

/**
 * Get available models, or only one kind of them
 */
export async function getModels(
    kind?: ModelKind,
    options?: ModelListOptions,
): Promise<ModelInfo[]> {
    return getClient().models(kind, options);
}

// ============================================================================
// Transcription (STT) Functions
// ============================================================================

/**
 * Transcribe audio to text
 *
 * @example
 * ```ts
 * import fs from 'fs';
 * const file = fs.readFileSync('speech.mp3');
 * const audio = Uint8Array.from(file).buffer;
 * const { text } = await transcribe(audio);
 * ```
 */
export async function transcribe(
    audio: ArrayBuffer | Blob,
    options: TranscribeOptions & { responseFormat: "diarized_json" },
): Promise<TranscriptionDiarizedResponse>;
export async function transcribe(
    audio: ArrayBuffer | Blob,
    options: TranscribeOptions & { responseFormat: "verbose_json" },
): Promise<TranscriptionVerboseResponse>;
export async function transcribe(
    audio: ArrayBuffer | Blob,
    options?: TranscribeOptions,
): Promise<TranscriptionResponse>;
export async function transcribe(
    audio: ArrayBuffer | Blob,
    options?: TranscribeOptions,
): Promise<TranscriptionResponse> {
    return getClient().transcribe(audio, options);
}

// ============================================================================
// Embeddings Functions
// ============================================================================

/**
 * Generate vector embeddings (OpenAI-compatible)
 *
 * @example
 * ```ts
 * const { data } = await embeddings('Hello world');
 * console.log(data[0].embedding);
 * ```
 */
export async function embeddings(
    input: EmbeddingInput,
    options?: EmbeddingsOptions,
): Promise<EmbeddingsResponse> {
    return getClient().embeddings(input, options);
}

// ============================================================================
// Media Upload Functions
// ============================================================================

/**
 * Upload media and get a public URL
 *
 * @example
 * ```ts
 * const result = await upload(imageBuffer, {
 *   contentType: 'image/jpeg',
 *   tags: ['cats'],
 * });
 * console.log(result.url);
 * ```
 */
export async function upload(
    data: ArrayBuffer | Blob,
    options?: UploadOptions,
): Promise<UploadResponse> {
    return getClient().upload(data, options);
}

// ============================================================================
// Decisions (TypeSafe / Jev)
// ============================================================================

/**
 * Request typed decisions using TypeSafe / Jev models (POST /alpha/decisions).
 */
export function decision(options: DecisionOptions): Promise<DecisionResponse> {
    return getClient().decision(options);
}

// ============================================================================
// BYOP Functions
// ============================================================================

/**
 * Build a BYOP authorization URL
 *
 * @example
 * ```ts
 * const url = authorizeUrl({
 *   redirectUrl: 'https://myapp.com/callback',
 *   models: ['black-forest-labs/flux.1-schnell', 'openai/gpt-5.4-nano'],
 *   budget: 10,
 * });
 * ```
 */
export function authorizeUrl(options: AuthorizeOptions): string {
    return Pollinations.authorizeUrl(options);
}

/**
 * Start OAuth device flow for headless/CLI authentication. Does NOT
 * require an existing API key — use the returned access token to
 * configure the SDK.
 *
 * @example
 * ```ts
 * const auth = await authorizeDevice();
 * console.log(`Visit ${auth.verificationUri} and enter: ${auth.userCode}`);
 * const accessToken = await auth.poll();
 * configure({ apiKey: accessToken });
 * ```
 */
export async function authorizeDevice(
    options?: AuthorizeDeviceOptions,
): Promise<DeviceAuthorization> {
    return Pollinations.authorizeDevice(options);
}

/**
 * Get the authenticated user's identity. Uses the currently configured
 * API key (from `configure()` or the `POLLINATIONS_API_KEY` env var).
 *
 * @example
 * ```ts
 * const user = await userInfo();
 * console.log(user.name, user.preferred_username);
 * ```
 */
export async function userInfo(): Promise<UserInfo> {
    return getClient().userInfo();
}

// ============================================================================
// Account Functions
// ============================================================================

/**
 * Get user profile
 */
export async function getProfile(): Promise<AccountProfile> {
    return getClient().accountProfile();
}

/**
 * Get account balance
 */
export async function getBalance(): Promise<AccountBalance> {
    return getClient().accountBalance();
}

/**
 * Get usage history
 */
export async function getUsage(
    options: UsageOptions & { format: "csv" },
): Promise<string>;
export async function getUsage(options?: UsageOptions): Promise<UsageResponse>;
export async function getUsage(
    options?: UsageOptions,
): Promise<UsageResponse | string> {
    return getClient().accountUsage(options as UsageOptions);
}

/**
 * Get usage history for the currently configured API key only.
 */
export async function getKeyUsage(
    options: KeyUsageOptions & { format: "csv" },
): Promise<string>;
export async function getKeyUsage(
    options?: KeyUsageOptions,
): Promise<UsageResponse>;
export async function getKeyUsage(
    options?: KeyUsageOptions,
): Promise<UsageResponse | string> {
    return getClient().accountKeyUsage(options as KeyUsageOptions);
}

/**
 * Get daily usage summary
 */
export async function getDailyUsage(
    options: DailyUsageOptions & { format: "csv" },
): Promise<string>;
export async function getDailyUsage(
    options?: DailyUsageOptions,
): Promise<DailyUsageResponse>;
export async function getDailyUsage(
    options?: DailyUsageOptions,
): Promise<DailyUsageResponse | string> {
    return getClient().accountUsageDaily(options as DailyUsageOptions);
}

/**
 * Validate API key and get key info
 */
export async function validateKey(): Promise<KeyInfo> {
    return getClient().validateKey();
}

/**
 * List all API keys on the authenticated account.
 *
 * @example
 * ```ts
 * const keys = await listKeys();
 * keys.forEach(k => console.log(k.name, k.prefix, k.enabled));
 * ```
 */
export async function listKeys(): Promise<AccountKey[]> {
    return getClient().listKeys();
}

/**
 * Create a new API key. The returned `key` field is only shown once —
 * store it immediately.
 *
 * @example
 * ```ts
 * const created = await createKey({
 *   name: 'my-bot',
 *   type: 'secret',
 *   accountPermissions: ['usage'],
 * });
 * console.log('Save this key — it will not be shown again:', created.key);
 * ```
 */
export async function createKey(
    options: CreateKeyOptions,
): Promise<CreatedKey> {
    return getClient().createKey(options);
}

/**
 * Revoke an API key by its id (from `listKeys()`).
 *
 * @example
 * ```ts
 * await revokeKey('key_abc123');
 * ```
 */
export async function revokeKey(id: string): Promise<void> {
    return getClient().revokeKey(id);
}

/**
 * List your static sites and the account's site limits.
 */
export async function listSites(): Promise<SitesResponse> {
    return getClient().listSites();
}

/**
 * Publish a static site at `https://<name>.pollinations.app` with inline
 * files (up to 5 MB per request); `index.html` is required.
 *
 * @example
 * ```ts
 * const site = await deploySite('my-app', [
 *   { file: 'index.html', data: '<h1>Hello</h1>' },
 * ]);
 * ```
 */
export async function deploySite(
    name: string,
    files: SiteFile[],
): Promise<Site> {
    return getClient().deploySite(name, files);
}

/**
 * Take a site offline and free its name.
 */
export async function deleteSite(name: string): Promise<void> {
    return getClient().deleteSite(name);
}
