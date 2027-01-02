export interface PollinationsConfig {
    /** Called for each empty completion that uses reasoning tokens and reaches its output limit. By default the SDK warns once per client. */
    onWarning?: (warning: {
        code: "reasoning_exhausted";
        message: string;
        reasoningTokens: number;
    }) => void;
    /** API key for authentication (get one at https://enter.pollinations.ai/keys) */
    apiKey?: string;
    /** Base URL for the API (defaults to https://gen.pollinations.ai) */
    baseUrl?: string;
    /** Default timeout in ms for all requests (default: 300000 = 5min) */
    timeout?: number;
    /** Timeout in ms for text requests (default: 300000 = 5min) */
    textTimeout?: number;
    /** Timeout in ms for image requests (default: 600000 = 10min) */
    imageTimeout?: number;
    /** Timeout in ms for video and 3D requests (default: 1200000 = 20min) */
    videoTimeout?: number;
}

/** Common options for all request methods */
export interface RequestOptions {
    /** AbortSignal for request cancellation */
    signal?: AbortSignal;
}

// ============================================================================
// Image Generation
// ============================================================================

/** Image model (use getModels("image") to fetch available models) */
export type ImageModel = string;

/** Available video models */
export type VideoModel = string;

/** Image quality options */
export type ImageQuality = "low" | "medium" | "high" | "hd" | "auto";

/** Reasoning depth for supported image models */
export type ImageReasoningMode = "fast" | "balanced" | "pro";

/** Options for image generation */
export interface ImageGenerateOptions extends RequestOptions {
    /** Image model to use (server default: 'tongyi-mai/z-image-turbo') */
    model?: ImageModel;
    /** Image width in pixels (default: 1024) */
    width?: number;
    /** Image height in pixels (default: 1024) */
    height?: number;
    /** Model-specific output resolution tier (for example, "1k" or "2k") */
    resolution?: string;
    /** Generation seed, where the model supports it (server default: 42) */
    seed?: number;
    /** Enable safety content filters (default: false) */
    safe?: boolean;
    /** Output quality (default: 'medium') */
    quality?: ImageQuality;
    /** Output format on models that accept an explicit format */
    outputFormat?: "png" | "webp" | "gif";
    /** Number of frames for animated GIF output */
    frameCount?: number;
    /** Display time for each GIF frame in milliseconds */
    frameDurationMs?: number;
    /** Reference image URL(s) for image-to-image generation */
    referenceImage?: string | string[];
    /** Enable transparent background - outputs PNG (default: false) */
    transparent?: boolean;
    /** How closely to follow prompt, 1-20 (higher = stricter) */
    guidanceScale?: number;
    /**
     * Reasoning mode for supported image models.
     * Booleans are accepted for backward compatibility: true = "pro",
     * false = "balanced".
     */
    reasoning?: boolean | ImageReasoningMode;
}

/** Options for image editing (POST /v1/images/edits) */
export interface ImageEditOptions extends RequestOptions {
    /** Image model to use (server default: 'openai/gpt-image-1-mini') */
    model?: ImageModel;
    /** Source image URLs or local files for editing */
    image?: string | Blob | Array<string | Blob>;
}

/** Response from image generation */
export interface ImageResponse {
    /** The generated image as a Buffer (Node.js) or ArrayBuffer (browser) */
    buffer: ArrayBuffer;
    /** Content type (image/jpeg or image/png) */
    contentType: string;
    /** Stored media URL of the image, or "" if the response has none */
    url: string;
}

/** A finished async media job's binary file (image, video, audio, or 3D). */
export interface MediaJobResult {
    buffer: ArrayBuffer;
    contentType: string;
}

/** A cached request may complete immediately instead of returning an id. */
export type MediaJobSubmission =
    | { id: string; status: "pending" | "succeeded"; status_url: string }
    | { status: "succeeded"; result: MediaJobResult };

export interface MediaJobStatus {
    id: string;
    status: "pending" | "succeeded" | "failed";
    created_at: number;
    completed_at?: number;
    result_url?: string;
    error?: { httpStatus: number; message: string };
}

// ============================================================================
// Video Generation
// ============================================================================

/** Options for video generation */
export interface VideoGenerateOptions extends RequestOptions {
    /** Video model to use (server default: 'google/veo-3.1-fast') */
    model?: VideoModel;
    /** Duration in seconds (supported range varies by model) */
    duration?: number;
    /** Aspect ratio (e.g., '16:9', '9:16', '1:1') */
    aspectRatio?: string;
    /** Model-specific output resolution tier (for example, "720p" or "1080p") */
    resolution?: string;
    /** Seed for reproducible generation */
    seed?: number;
    /** Enable audio generation where supported by the selected video model */
    audio?: boolean;
    /** Reference image URL(s) for image-to-video. For video, image[0] is the start frame and image[1] is the end frame when supported. */
    referenceImage?: string | string[];
    /** Public image URL(s) for visual guidance, separate from first/last frames. See video_capabilities on https://gen.pollinations.ai/models for model support. */
    referenceImages?: string | string[];
    /** Public video URL(s) for motion or style guidance. See video_capabilities on https://gen.pollinations.ai/models for model support. */
    referenceVideos?: string | string[];
    /** Public audio URL(s) for audio-driven generation. See video_capabilities on https://gen.pollinations.ai/models for model support. */
    referenceAudios?: string | string[];
    /** Enable safety content filters (default: false) */
    safe?: boolean;
}

/** Response from video generation */
export interface VideoResponse {
    /** The generated video as a Buffer (Node.js) or ArrayBuffer (browser) */
    buffer: ArrayBuffer;
    /** Content type (video/mp4) */
    contentType: string;
    /** Stored media URL from the rel="enclosure" Link header, or undefined if absent */
    url?: string;
}

export interface Model3dGenerateOptions extends RequestOptions {
    model?: string;
    referenceImage?: string | string[];
    resolution?: "low" | "medium" | "high";
    seed?: number;
    safe?: boolean;
}

export interface Model3dResponse {
    buffer: ArrayBuffer;
    contentType: string;
    url: string;
}

// ============================================================================
// Text Generation
// ============================================================================

/** Text model (use getModels("text") to fetch available models) */
export type TextModel = string;

/** Message roles for chat */
export type MessageRole =
    | "system"
    | "developer"
    | "user"
    | "assistant"
    | "tool"
    | "function";

/** Text content part */
export interface TextContentPart {
    type: "text";
    text: string;
}

/** Image content part for vision */
export interface ImageContentPart {
    type: "image_url";
    image_url: {
        url: string;
        detail?: "auto" | "low" | "high";
        mime_type?: string;
    };
}

/** Video content part */
export interface VideoContentPart {
    type: "video_url";
    video_url: {
        url: string;
        mime_type?: string;
    };
}

/** Audio content part */
export interface AudioContentPart {
    type: "input_audio";
    input_audio: {
        /** Base64 encoded audio data */
        data: string;
        format: "wav" | "mp3" | "flac" | "opus" | "pcm16";
    };
}

/** File content part */
export interface FileContentPart {
    type: "file";
    file: {
        file_data?: string;
        file_id?: string;
        file_name?: string;
        file_url?: string;
        mime_type?: string;
    };
}

/** All possible content parts */
export type MessageContentPart =
    | TextContentPart
    | ImageContentPart
    | VideoContentPart
    | AudioContentPart
    | FileContentPart;

/** Message content - either a string or array of content parts */
export type MessageContent = string | MessageContentPart[];

/** A chat message */
export interface Message {
    role: MessageRole;
    content: MessageContent | null;
    /** Assistant tool calls, replayed before the matching tool results. */
    tool_calls?: ToolCall[];
    name?: string;
    /** For tool messages */
    tool_call_id?: string;
}

/** Options for simple text generation */
export interface TextGenerateOptions extends RequestOptions {
    /** Text model to use (server default: 'openai/gpt-5.4-nano') */
    model?: TextModel;
    /** System prompt to set context */
    systemPrompt?: string;
    /** Seed for reproducible generation */
    seed?: number;
    /** Return response as JSON (default: false) */
    json?: boolean;
    /** Temperature 0-2, higher = more creative (default: 1) */
    temperature?: number;
    /** Maximum tokens to generate */
    maxTokens?: number;
    /** Frequency penalty -2 to 2 */
    frequencyPenalty?: number;
    /** Presence penalty -2 to 2 */
    presencePenalty?: number;
    /** @deprecated Ignored. Use `textStream()` or `generateTextStream()` for streaming. */
    stream?: boolean;
}

/** Response format options */
export type ResponseFormat =
    | { type: "text" }
    | { type: "json_object" }
    | { type: "json_schema"; json_schema: JsonSchema };

/** JSON schema for structured output */
export interface JsonSchema {
    name: string;
    description?: string;
    schema: Record<string, unknown>;
    strict?: boolean;
}

/** Tool definition */
export interface Tool {
    type: "function";
    function: {
        name: string;
        description?: string;
        parameters?: Record<string, unknown>;
        strict?: boolean;
    };
}

/** Built-in tool types */
export type BuiltInToolType =
    | "code_execution"
    | "google_search"
    | "google_maps"
    | "url_context"
    | "computer_use"
    | "file_search";

/** Capabilities that router models can delegate to downstream models. */
export const CHAT_ROUTING_CAPABILITIES = [
    "text",
    "web_search",
    "image_generation",
    "image_editing",
    "video",
    "audio",
] as const;

/** Capability names accepted by router-model routing preferences. */
export type ChatRoutingCapability = (typeof CHAT_ROUTING_CAPABILITIES)[number];

/** Optional downstream-model overrides for router models. */
export type ChatRouting = Partial<Record<ChatRoutingCapability, string>>;

/** Options for chat completions (POST endpoint) */
export interface ChatOptions extends RequestOptions {
    /** Text model to use (server default: 'openai/gpt-5.4-nano') */
    model?: TextModel;
    /**
     * Per-capability downstream model overrides for router models. Sent as
     * `metadata`, with `text` as `metadata.model`.
     */
    routing?: ChatRouting;
    /** Temperature 0-2 (default: 1) */
    temperature?: number;
    /** Top P sampling 0-1 (default: 1) */
    topP?: number;
    /** Maximum tokens to generate */
    maxTokens?: number;
    /** Frequency penalty -2 to 2 */
    frequencyPenalty?: number;
    /** Presence penalty -2 to 2 */
    presencePenalty?: number;
    /** Repetition penalty */
    repetitionPenalty?: number;
    /** Stop sequences (max 4) */
    stop?: string | string[];
    /** Safety filters (default: off). `true` turns on `privacy,secrets`; a comma-separated feature list such as `"privacy,sexual"` picks them. */
    safe?: boolean | string;
    /** Seed for reproducible generation */
    seed?: number;
    /** @deprecated Ignored. Use `chatStream()` for streaming. */
    stream?: boolean;
    /** Include usage stats in streaming response */
    streamOptions?: { include_usage?: boolean };
    /** Response format */
    responseFormat?: ResponseFormat;
    /** Tools available to the model */
    tools?: (Tool | { type: BuiltInToolType })[];
    /** Tool choice: 'none', 'auto', 'required', or specific function */
    toolChoice?:
        | "none"
        | "auto"
        | "required"
        | { type: "function"; function: { name: string } };
    /** Allow parallel tool calls (default: true) */
    parallelToolCalls?: boolean;
    /** Reasoning effort for thinking models */
    reasoningEffort?:
        | "none"
        | "minimal"
        | "low"
        | "medium"
        | "high"
        | "xhigh"
        | "max";
    /** Output modalities */
    modalities?: ("text" | "audio")[];
    /** Audio output options */
    audio?: {
        voice?: AudioVoice;
        format?: AudioFormat;
    };
    /** User identifier for tracking */
    user?: string;
    /** Logit bias for token probabilities */
    logitBias?: Record<string, number>;
    /** Return log probabilities */
    logprobs?: boolean;
    /** Number of top log probabilities to return (0-20) */
    topLogprobs?: number;
    /** Legacy function calling (use tools instead) */
    functions?: FunctionDefinition[];
    /** Legacy function call control (use toolChoice instead) */
    functionCall?: "none" | "auto" | { name: string };
}

/** Legacy function definition (use Tool instead) */
export interface FunctionDefinition {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
}

/** A tool call in the response */
export interface ToolCall {
    id: string;
    type: "function";
    function: {
        name: string;
        arguments: string;
    };
}

/** Token usage information */
export interface CompletionUsage {
    prompt_tokens: number;
    completion_tokens: number;
    reasoning_tokens?: number;
    total_tokens: number;
    prompt_tokens_details?: {
        cached_tokens?: number;
        audio_tokens?: number;
    };
    completion_tokens_details?: {
        reasoning_tokens?: number;
        audio_tokens?: number;
    };
}

/** A choice in the chat response */
export interface ChatChoice {
    index: number;
    message: {
        role: "assistant";
        content: string | null;
        refusal?: string | null;
        tool_calls?: ToolCall[];
        audio?: {
            transcript: string;
            data: string;
            id: string;
            expires_at: number;
        } | null;
        reasoning_content?: string | null;
    };
    /** Providers may omit this field or return their own reason, e.g. "max_tokens". */
    finish_reason?: string | null;
    logprobs?: {
        content?: Array<{
            token: string;
            logprob: number;
            bytes?: number[];
            top_logprobs?: Array<{
                token: string;
                logprob: number;
                bytes?: number[];
            }>;
        }>;
    } | null;
}

/** Chat completion response */
export interface ChatResponse {
    id: string;
    object: "chat.completion";
    created: number;
    model: string;
    choices: ChatChoice[];
    usage?: CompletionUsage;
    system_fingerprint?: string | null;
    citations?: string[];
}

/** A chunk in streaming response */
export interface ChatStreamChunk {
    id: string;
    object: "chat.completion.chunk";
    created: number;
    model: string;
    choices: Array<{
        index: number;
        delta: {
            role?: Exclude<MessageRole, "function">;
            content?: string | null;
            /** Deprecated OpenAI function-call delta. */
            function_call?: {
                name?: string;
                arguments?: string;
            };
            refusal?: string | null;
            tool_calls?: Array<{
                index: number;
                id?: string;
                type?: "function";
                function?: {
                    name?: string;
                    arguments?: string;
                };
            }>;
        };
        finish_reason:
            | "stop"
            | "length"
            | "tool_calls"
            | "content_filter"
            | "function_call"
            | null;
        logprobs?: ChatChoice["logprobs"];
    }>;
    usage?: CompletionUsage | null;
    service_tier?: "auto" | "default" | "flex" | "scale" | "priority" | null;
    system_fingerprint?: string;
}

// ============================================================================
// Audio Generation
// ============================================================================

/** Voice option for audio generation */
export type AudioVoice = string;

/** Audio format options */
export type AudioFormat = "wav" | "mp3" | "flac" | "opus" | "pcm16";

/** Dedicated audio/music model */
export type AudioModel = "elevenlabs" | "elevenmusic" | string;

/** Options for text-to-speech generation (GET /audio/{text} or POST /v1/audio/speech) */
export interface AudioGenerateOptions extends RequestOptions {
    /** Voice to use (server default: 'alloy') */
    voice?: AudioVoice;
    /** Audio model to use (server default: 'openai/tts-1') */
    model?: AudioModel;
    /** Duration in seconds (for music models like elevenmusic) */
    duration?: number;
    /** Seed for reproducibility */
    seed?: number;
    /** Safety filters (default: off). `true` turns on `privacy,secrets`; a comma-separated feature list such as `"privacy,sexual"` picks them. */
    safe?: boolean | string;
    /** Output format; defaults and supported formats depend on the model */
    responseFormat?: "mp3" | "opus" | "aac" | "flac" | "wav" | "pcm";
    /** Music without vocals (ElevenLabs Music v2 and v2.5) */
    instrumental?: boolean;
    /** Emotion or style for models that follow one, such as Gemini TTS */
    instructions?: string;
    /** Public video URL to add sound effects to (`sonilo/sonilo-1.1-sfx`) */
    referenceVideo?: string;
}

/** Options for POST /v1/audio/speech */
export interface AudioSpeechOptions extends AudioGenerateOptions {
    /** Speech speed, 0.25 to 4 (`openai/tts-1` and `openai/tts-1-hd`) */
    speed?: number;
    /** Public audio URL for models that support reference audio */
    referenceAudio?: string;
}

export interface AudioSpeechWithTimestampsOptions extends RequestOptions {
    model?: AudioModel;
    voice?: AudioVoice;
    responseFormat?: "mp3" | "opus" | "aac" | "wav" | "pcm";
    seed?: number;
}

export interface SpeechAlignment {
    characters: string[];
    character_start_times_seconds: number[];
    character_end_times_seconds: number[];
}

export interface SpeechWordTiming {
    word: string;
    start: number;
    end: number;
}

export interface AudioSpeechWithTimestampsResponse {
    audio_base64: string;
    alignment?: SpeechAlignment | null;
    normalized_alignment?: SpeechAlignment | null;
    /** Words from normalized text, or [] when normalized timings are unavailable. */
    words: SpeechWordTiming[];
}

/** File-based voice conversion or speech isolation. */
export interface AudioTransformOptions extends RequestOptions {
    operation: "voice-changer" | "voice-isolator";
    model?: AudioModel;
    /** Target voice for voice-changer. */
    voice?: AudioVoice;
    /** Output format for voice-changer. Default: "mp3" */
    responseFormat?: "mp3" | "opus" | "aac" | "wav" | "pcm";
}

/** Multipart options for the stem separation endpoint. */
export interface StemSeparationOptions extends RequestOptions {
    model?: AudioModel;
    stemVariationId?: "two_stems_v1" | "six_stems_v1";
}

/** Response from dedicated audio endpoints (binary audio data) */
export interface AudioBinaryResponse {
    /** The generated audio as a Buffer (Node.js) or ArrayBuffer (browser) */
    buffer: ArrayBuffer;
    /** Content type (audio/mpeg) */
    contentType: string;
}

/** Audio response from chat with audio modality */
export interface AudioResponse {
    /** Transcript of the audio */
    transcript: string;
    /** Base64 encoded audio data */
    data: string;
    /** Audio ID */
    id: string;
    /** Expiration timestamp */
    expiresAt: number;
}

// ============================================================================
// Speech-to-Text (Transcription)
// ============================================================================

/** STT model options */
export type TranscriptionModel =
    | "whisper-large-v3"
    | "whisper-1"
    | "scribe"
    | "universal-2"
    | "universal-3.5-pro"
    | "universal-3-pro"
    | string;

/** Response format for transcription */
export type TranscriptionResponseFormat =
    | "json"
    | "text"
    | "verbose_json"
    | "srt"
    | "vtt"
    | "diarized_json";

/** Options for speech-to-text transcription */
export interface TranscribeOptions extends RequestOptions {
    /** Model to use (server default: 'openai/whisper-large-v3') */
    model?: TranscriptionModel;
    /** Language code (ISO-639-1, e.g. 'en', 'fr') */
    language?: string;
    /** Response format (default: 'json') */
    responseFormat?: TranscriptionResponseFormat;
    /** Optional positive integer speaker count hint for diarized_json */
    speakersExpected?: number;
    /** Optional prompt to guide transcription style */
    prompt?: string;
    /** Temperature 0-1 for sampling */
    temperature?: number;
}

/** Transcription response */
export interface TranscriptionResponse {
    /** Transcribed text */
    text: string;
}

/** Transcription response with speaker-labelled segments. */
export interface TranscriptionDiarizedResponse extends TranscriptionResponse {
    task: "transcribe";
    /** Duration of the input audio in seconds. */
    duration: number;
    usage:
        | { type: "duration"; seconds: number }
        | {
              type: "tokens";
              input_tokens: number;
              input_token_details: {
                  audio_tokens: number;
                  text_tokens: number;
              };
              output_tokens: number;
              total_tokens: number;
          };
    segments: Array<{
        type: "transcript.text.segment";
        id: string;
        speaker: string;
        text: string;
        start: number;
        end: number;
    }>;
}

/** Verbose transcription response with word/segment details */
export interface TranscriptionVerboseResponse extends TranscriptionResponse {
    task: string;
    language: string;
    duration: number;
    words?: Array<{ word: string; start: number; end: number }>;
    segments?: Array<{ id: number; start: number; end: number; text: string }>;
}

// ============================================================================
// Embeddings
// ============================================================================

/** Embedding model (use getModels() to fetch available models) */
export type EmbeddingModel = string;

/** A multimodal content part accepted by embedding models */
export type EmbeddingContentPart =
    | TextContentPart
    | ImageContentPart
    | { type: "input_audio"; input_audio: { data: string; format: string } }
    | VideoContentPart;

/**
 * Input for embeddings: a text, a batch of texts, or multimodal content
 * parts (text, image_url, input_audio, video_url).
 */
export type EmbeddingInput =
    | string
    | string[]
    | EmbeddingContentPart
    | EmbeddingContentPart[];

/** Gemini text-specific task hint */
export type EmbeddingTaskType =
    | "SEMANTIC_SIMILARITY"
    | "CLASSIFICATION"
    | "CLUSTERING"
    | "RETRIEVAL_DOCUMENT"
    | "RETRIEVAL_QUERY"
    | "CODE_RETRIEVAL_QUERY"
    | "QUESTION_ANSWERING"
    | "FACT_VERIFICATION";

/** Options for embeddings (POST /v1/embeddings) */
export interface EmbeddingsOptions extends RequestOptions {
    /** Embedding model to use; uses the server default when omitted */
    model?: EmbeddingModel;
    /** Output embedding dimensions, 128-4096 (model-specific limits apply) */
    dimensions?: number;
    /** Output encoding for the embedding vector (default: 'float') */
    encodingFormat?: "float" | "base64";
    /** Gemini text-specific task hint */
    taskType?: EmbeddingTaskType;
    /** Cohere-specific input role: 'document' when indexing, 'query' when searching */
    inputType?: "query" | "document";
}

/** A single embedding result */
export interface Embedding {
    object: "embedding";
    /** Float vector, or base64 Float32 (little-endian) when encodingFormat='base64' */
    embedding: number[] | string;
    /** Index of the embedding in the list */
    index: number;
}

/** Token usage for an embeddings request */
export interface EmbeddingUsage {
    prompt_tokens: number;
    total_tokens: number;
}

/** Embeddings response (OpenAI-compatible) */
export interface EmbeddingsResponse {
    object: "list";
    data: Embedding[];
    model: string;
    usage: EmbeddingUsage;
}

// ============================================================================
// Media Upload
// ============================================================================

/** Options for media upload */
export interface UploadOptions extends RequestOptions {
    /** Original filename (optional) */
    name?: string;
    /** Content type (auto-detected if omitted) */
    contentType?: string;
    /** Tags that publish the upload to public tag galleries */
    tags?: string[];
}

/** Response from media upload */
export interface UploadResponse {
    /** Unique media id (also the retrieval id) */
    id: string;
    /** Public URL for the uploaded media */
    url: string;
    /** Content type of the uploaded file */
    contentType: string;
    /** File size in bytes */
    size: number;
    /** Tags the upload was published with; present only when tagged */
    tags?: string[];
}

// ============================================================================
// Responses (POST /v1/responses)
// ============================================================================

/** A function the model may call; you run it and send its output back. */
export interface ResponsesFunctionTool {
    type: "function";
    name: string;
    description?: string;
    /** JSON Schema of the arguments */
    parameters?: Record<string, unknown>;
    strict?: boolean | null;
}

export interface ResponsesFunctionCall {
    type: "function_call";
    id?: string;
    /** Send this back in the matching `function_call_output` */
    call_id: string;
    name: string;
    /** JSON-encoded arguments */
    arguments: string;
    status?: string;
}

export interface ResponsesFunctionCallOutput {
    type: "function_call_output";
    call_id: string;
    output: string | unknown[];
}

export interface ResponsesOutputMessage {
    type: "message";
    id?: string;
    role: "assistant";
    status?: string;
    content: (
        | { type: "output_text"; text: string; annotations?: unknown[] }
        | { type: "refusal"; refusal: string }
    )[];
}

export interface ResponsesReasoning {
    type: "reasoning";
    id?: string;
    summary?: unknown[];
    content?: unknown[];
    /** Returned with `include: ["reasoning.encrypted_content"]` */
    encrypted_content?: string | null;
}

export type ResponsesOutputItem =
    | ResponsesOutputMessage
    | ResponsesFunctionCall
    | ResponsesFunctionCallOutput
    | ResponsesReasoning;

export interface ResponsesInputMessage {
    type?: "message";
    role: "user" | "assistant" | "system" | "developer";
    content:
        | string
        | (
              | { type: "input_text"; text: string }
              | { type: "input_image"; image_url: string; detail?: string }
          )[];
}

/** An input message, or an item from an earlier `output` */
export type ResponsesInputItem = ResponsesInputMessage | ResponsesOutputItem;

/** Options for the Responses API (POST /v1/responses) */
export interface ResponsesOptions extends RequestOptions {
    /** Text model or agent */
    model?: string;
    /** The prompt, or the whole conversation: the API keeps no state */
    input: string | ResponsesInputItem[];
    instructions?: string;
    tools?: ResponsesFunctionTool[];
    toolChoice?:
        | "auto"
        | "none"
        | "required"
        | { type: "function"; name: string };
    parallelToolCalls?: boolean;
    reasoning?: {
        effort?: ChatOptions["reasoningEffort"];
        summary?: "auto" | "concise" | "detailed";
    };
    /** `["reasoning.encrypted_content"]` keeps reasoning across turns */
    include?: string[];
    /** Output format, for example `{ format: { type: "json_object" } }` */
    text?: Record<string, unknown>;
    /** Maximum generated tokens, including reasoning */
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    /** Safety filters (default: off). `true` turns on `privacy,secrets`; a comma-separated feature list such as `"privacy,sexual"` picks them. */
    safe?: boolean | string;
}

export interface ResponsesUsage {
    input_tokens: number;
    input_tokens_details?: { cached_tokens?: number | null } | null;
    output_tokens: number;
    output_tokens_details?: { reasoning_tokens?: number | null } | null;
    total_tokens: number;
}

/** Response object of the Responses API */
export interface ResponsesResult {
    id: string;
    object: "response";
    created_at?: number;
    model: string;
    status: "completed" | "incomplete" | "failed" | "in_progress" | "queued";
    output: ResponsesOutputItem[];
    usage: ResponsesUsage | null;
    error?: { code?: string | null; message?: string } | null;
    incomplete_details?: { reason?: string } | null;
}

/**
 * Native streaming events. Providers also send types that are not listed; to
 * check for one, cast first: `(event.type as string) === "response.queued"`.
 * An open member here would make `delta` and `response` unknown after a check.
 */
export type ResponsesEvent =
    | {
          type:
              | "response.created"
              | "response.in_progress"
              | "response.completed"
              | "response.incomplete"
              | "response.failed";
          response: ResponsesResult;
      }
    | {
          type: "response.output_item.added" | "response.output_item.done";
          output_index: number;
          item: ResponsesOutputItem;
      }
    | {
          type:
              | "response.output_text.delta"
              | "response.refusal.delta"
              | "response.reasoning.delta"
              | "response.reasoning_text.delta"
              | "response.reasoning_summary_text.delta"
              | "response.function_call_arguments.delta";
          item_id: string;
          output_index: number;
          /** Which content part of the item the text belongs to */
          content_index?: number;
          delta: string;
      }
    | {
          type: "error";
          code?: string | null;
          message?: string;
          /** Some providers nest the code and message here */
          error?: { code?: string | null; message?: string };
      };

// ============================================================================
// Decisions (TypeSafe / Jev)
// ============================================================================

/**
 * State, instructions, and criteria accept a string, object, or array.
 */
export type DecisionContent = string | Record<string, unknown> | unknown[];

/** A choice question between named options */
export interface ChoiceQuestion {
    type: "choice";
    /** What to decide */
    instructions: DecisionContent;
    /** Selectable options mapped to what each one means (or null) */
    criteria: Record<string, DecisionContent | null>;
}

/** A score question on an ordered scale */
export interface ScoreQuestion {
    type: "score";
    /** What to rate */
    instructions: DecisionContent;
    /** Ordered rungs from lowest to highest (at least 2 levels) */
    criteria: DecisionContent[];
}

/** A yes/no proposition question evaluating probability (0 to 1) */
export interface NoulQuestion {
    type: "noul";
    /** The yes/no proposition to evaluate */
    instructions: DecisionContent;
    /** Optional descriptions of what true and false mean */
    criteria?: {
        true?: DecisionContent | null;
        false?: DecisionContent | null;
    };
}

/** A typed decision question: choice, score, or noul */
export type DecisionQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion;

/** Answer for a choice question */
export interface ChoiceAnswer {
    type: "choice";
    /** The selected criteria key */
    choice: string;
    /** Probability assigned to each option */
    probabilities: Record<string, number>;
    /** Confidence score between 0 and 1 */
    confidence: number;
}

/** Answer for a score question */
export interface ScoreAnswer {
    type: "score";
    /** Position on the criteria scale (can be fractional) */
    score: number;
    /** Maps each scale index back to its criteria entry */
    legend: Record<string, unknown>;
    /** Probability assigned to each scale index */
    probabilities: Record<string, number>;
    /** Confidence score between 0 and 1 */
    confidence: number;
}

/** Answer for a noul question */
export interface NoulAnswer {
    type: "noul";
    /** Probability that the proposition is true, 0 to 1 */
    noul: number;
}

/** Typed answer matching the question type */
export type DecisionAnswer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

/** Token usage for a decision request */
export interface DecisionUsage {
    input_tokens: number;
    output_tokens: number;
}

/** Options for requesting a decision (POST /alpha/decisions) */
export interface DecisionOptions extends RequestOptions {
    /** Decision model to use (default: 'typesafe/jev-1.14') */
    model?: string;
    /** The facts/context to decide on */
    state: DecisionContent;
    /** Questions to answer about the state, keyed by custom names */
    questions: Record<string, DecisionQuestion>;
}

/** Response from the decisions endpoint */
export interface DecisionResponse {
    id: string;
    model: string;
    provider: string;
    answers: Record<string, DecisionAnswer>;
    usage: DecisionUsage;
}

// ============================================================================
// BYOP (Pollinations Pay)
// ============================================================================

/** Account permission scopes */
export type AccountPermission = "profile" | "usage" | "keys" | "machines";

/** Options for building a BYOP authorization URL */
export interface AuthorizeOptions {
    /** URL to redirect back to after authorization */
    redirectUrl: string;
    /** Your app's publishable key (shows app name to user) */
    appKey?: string;
    /** OAuth state value echoed back to the redirect URL */
    state?: string;
    /** Authorization host (defaults to https://enter.pollinations.ai) */
    authBaseUrl?: string;
    /** Model categories (e.g. `image`, `text`) or model IDs the key can use; a model ID allows only that model */
    models?: string[];
    /** Remaining budget in US dollars. Omit to use the default. */
    budget?: number;
    /** Key lifetime in days (default: 7) */
    expiry?: number;
    /** Account permissions to request */
    permissions?: AccountPermission[];
}

// ============================================================================
// Account
// ============================================================================

/** User profile information */
export interface AccountProfile {
    githubUsername: string | null;
    image: string | null;
    /** Only returned when the API key has the `profile` permission */
    name?: string | null;
    /** Only returned when the API key has the `profile` permission */
    email?: string | null;
    /** Whether the account may manage community endpoints */
    communityEndpointsAllowed: boolean;
    /** Whether Discord account connections are available */
    discordAvailable: boolean;
}

/** Account balance */
export interface AccountBalance {
    /**
     * Balance remaining for this caller, in US dollars. Budgeted API keys see the key budget
     * here, not the account total.
     */
    balance: number;
    /**
     * Full account balances. Present only when the caller can view account
     * usage (session or `account:usage`).
     */
    accountBalance?: {
        total: number;
        tier: number;
        paid: number;
    };
}

/** Quest reward earned by the authenticated account */
export interface AccountQuestReward {
    id: string;
    questId: string | null;
    title: string;
    pollenAmount: number;
    balanceBucket: string;
    earnedAt: string;
    claimedAt: string | null;
}

/** Quest catalog entry with the authenticated account's status */
export interface AccountQuest {
    id: string;
    title: string;
    description: string;
    category: string;
    state: "available" | "completed" | "coming_soon";
    status: "open" | "completed" | "coming_soon";
    rewardAmount: number;
    balanceBucket: "tier" | "pack";
    url: string | null;
    reward: AccountQuestReward | null;
}

/** Quest status response */
export interface AccountQuestsResponse {
    quests: AccountQuest[];
}

/** Usage record */
export interface UsageRecord {
    warning?: "reasoning_exhausted" | null;
    /** API key id for this request, if returned by the server. */
    api_key_id?: string | null;
    timestamp: string;
    /** Next page: pass as `before_event_id`, with `timestamp` as `before` */
    cursor_event_id: string;
    type: string;
    model: string;
    api_key: string;
    api_key_type: string;
    meter_source: string;
    input_text_tokens: number;
    input_cached_tokens: number;
    input_cache_write_tokens: number;
    input_audio_tokens: number;
    input_audio_seconds: number;
    input_image_tokens: number;
    /** Provider-reported video input tokens. Older servers may omit this field. */
    input_video_tokens?: number;
    output_text_tokens: number;
    output_reasoning_tokens: number;
    output_audio_tokens: number;
    output_audio_seconds: number;
    output_image_tokens: number;
    output_video_seconds: number;
    cost_usd: number;
    response_time_ms: number;
}

/** Usage response */
export interface UsageResponse {
    usage: UsageRecord[];
    count: number;
}

/** Options for fetching usage */
export interface UsageOptions {
    /** Response format (default: 'json') */
    format?: "json" | "csv";
    /** Number of days to include, max 90 (default: 30) */
    days?: number;
    /** Max records to return, 1-50000 (default: 100). CSV exports are capped at 50000. */
    limit?: number;
    /** ISO timestamp cursor for pagination */
    before?: string;
    /** Last record's `cursor_event_id`, used with `before` so same-second records are not skipped */
    before_event_id?: string;
    /** Exact period granularity */
    granularity?: "day" | "week" | "month";
    /** Exact period, e.g. YYYY-MM-DD, YYYY-WNN, or YYYY-MM */
    period?: string;
}

/** Options for fetching current-key usage */
export type KeyUsageOptions = UsageOptions;

/** Options for fetching daily usage */
export interface DailyUsageOptions {
    /** Response format (default: 'json') */
    format?: "json" | "csv";
    /** Number of days to include, max 90 (default: 90) */
    days?: number;
    /** Exact period granularity */
    granularity?: "day" | "week" | "month";
    /** Exact period, e.g. YYYY-MM-DD, YYYY-WNN, or YYYY-MM */
    period?: string;
    /** Filter to one or more API keys by id */
    api_key_ids?: string[];
}

/** Daily usage summary */
export interface DailyUsageRecord {
    reasoning_exhaustions?: number;
    /** After three prior cases on the same key and model with the same combined count of reasoning and text tokens within 24 hours. */
    repeated_reasoning_exhaustions?: number;
    /** API key id for this usage bucket, if returned by the server. */
    api_key_id?: string;
    /** Display name of the API key, or null for an unnamed key. */
    api_key?: string | null;
    date: string;
    model: string;
    meter_source: string;
    requests: number;
    cost_usd: number;
}

/** Daily usage response */
export interface DailyUsageResponse {
    usage: DailyUsageRecord[];
    count: number;
}

/** Developer earnings row for one (date, earning entity) bucket */
export interface DeveloperEarningsRow {
    /** Date bucket (YYYY-MM-DD); empty string on rollup rows */
    date: string;
    /** Earning entity id (BYOP app key or community model) */
    entity_id: string;
    entity_name: string;
    source: "byop_markup" | "community_model";
    requests: number;
    paid_requests: number;
    tier_requests: number;
    baseline_price: number;
    pollen_earned: number;
    paid_earned: number;
    tier_earned: number;
    cost_usd: number;
    reward_rate: number;
}

/** Response for GET /account/earnings */
export interface DeveloperEarningsResponse {
    daily: DeveloperEarningsRow[];
    perEntity: DeveloperEarningsRow[];
}

/** Options for fetching developer earnings (response format and time window) */
export type EarningsOptions = Pick<
    DailyUsageOptions,
    "format" | "days" | "granularity" | "period"
>;

/** API key validation response */
export interface KeyInfo {
    /** Opaque key ID for the owner-only editor; never the API key value. */
    id: string;
    valid: boolean;
    type: string;
    name?: string | null;
    expiresAt?: string | null;
    expiresIn?: number | null;
    permissions?: {
        models?: string[] | null;
        account?: string[] | null;
    };
    pollenBudget?: number | null;
    questPollenOnly?: boolean;
}

/** Detailed key record returned by GET /account/keys (list) */
export interface AccountKey {
    id: string;
    name: string;
    /** First few characters of the key (for identification) */
    start?: string;
    prefix: string;
    type?: string;
    createdAt: string;
    expiresAt: string | null;
    lastRequest: string | null;
    permissions: {
        models?: string[];
        account?: string[];
    } | null;
    metadata: Record<string, unknown> | null;
    pollenBalance: number | null;
    questPollenOnly?: boolean;
    enabled: boolean;
}

/** Key-scope permissions that can be granted on created keys. */
export type KeyAccountPermission = "profile" | "usage" | "keys" | string;

/** Options for POST /account/keys */
export interface CreateKeyOptions {
    /** Human-readable name */
    name: string;
    /** Key type (default: "secret") */
    type?: "secret" | "publishable";
    /** Expiry in seconds from creation */
    expiresIn?: number;
    /** Restrict to model categories (text, image, ...) or model IDs; a model ID allows only that model */
    allowedModels?: string[];
    /** Budget cap in US dollars */
    pollenBudget?: number;
    /**
     * Account permissions to grant (e.g. `["profile", "usage"]`).
     * Without this, scoped keys cannot read account state beyond their
     * own key metadata, budget, and per-key usage.
     * `"keys"` lets the new key create, list, and revoke keys.
     */
    accountPermissions?: KeyAccountPermission[];
    /** Never spend the paid balance; requests stop when the Quest balance runs out */
    questPollenOnly?: boolean;
    /**
     * Allowed OAuth redirect URIs for publishable app keys. Required when
     * creating a `publishable` key that drives the `/authorize` BYOP flow.
     * Matching pins scheme, host, port, and path; one trailing slash is
     * ignored; loopback ports are matched port-agnostically.
     */
    redirectUris?: string[];
    /**
     * Opt the publishable app key into developer earnings. Defaults to
     * `false` server-side; only meaningful on `type: "publishable"` keys.
     */
    earningsEnabled?: boolean;
}

/** A static site at `https://<name>.pollinations.app` */
export interface Site {
    name: string;
    url: string;
    createdAt: string;
    publishedAt: string | null;
    /** Taken down for breaking the terms; the name stays reserved */
    blocked: boolean;
}

/** One file of an inline site deploy, in Vercel's deployment shape */
export interface SiteFile {
    /** Path, e.g. `index.html` (required) or `assets/app.js` */
    file: string;
    data: string;
    /** Default `utf-8`; use `base64` for images and other binary files */
    encoding?: "utf-8" | "base64";
}

/** Response from GET /account/sites */
export interface SitesResponse {
    data: Site[];
    limits: {
        sites: number;
        bytesPerSite: number;
        filesPerSite: number;
        bytesPerFile: number;
        bytesPerInlineDeploy: number;
    };
}

/**
 * Response from POST /account/keys — includes the raw `key` value which
 * is ONLY shown at creation time. Store it immediately.
 */
export interface CreatedKey {
    id: string;
    /** The secret key value. Only returned once at creation. */
    key: string;
    name: string;
    type: string;
    prefix: string;
    expiresAt: string | null;
    permissions: {
        models?: string[];
        account?: string[];
    } | null;
    pollenBudget: number | null;
    questPollenOnly?: boolean;
}

// ============================================================================
// Model Information
// ============================================================================

/** Known model categories, in catalog display order. The canonical enum lives
 * in shared/registry (ModelInfoSchema); categories the SDK doesn't know yet
 * pass through the model catalog unfiltered and sort last. */
export const MODEL_CATEGORIES = [
    "image",
    "video",
    "text",
    "decision",
    "audio",
    "3d",
    "embedding",
    "realtime",
    "safety",
] as const;

/** Model category */
export type ModelCategory = (typeof MODEL_CATEGORIES)[number];

/** Inputs accepted by a model */
export type ModelInputModality = "text" | "image" | "audio" | "video";

/** Outputs produced by a model */
export type ModelOutputModality =
    | "text"
    | "image"
    | "audio"
    | "video"
    | "embedding"
    | "3d";

/** Per-model video frame-control capabilities (video models only) */
export type VideoCapability =
    | "start_frame"
    | "end_frame"
    | "keyframes"
    | "reference_images"
    | "reference_videos"
    | "reference_audios"
    | "audio_output";

/** Per-model agentic/text capabilities */
export type ModelCapability =
    | "tool_calling"
    | "reasoning"
    | "web_search"
    | "code_execution"
    | "pollinations_models";

/** Model information */
/** Model catalog to list: `/<kind>/models` on the API. */
export type ModelKind =
    | "text"
    | "image"
    | "video"
    | "audio"
    | "3d"
    | "embeddings";

export interface ModelStatusOptions extends RequestOptions {
    traffic?: "all" | "regular";
    minutes?: number;
}

export interface ModelStatusRow {
    model: string;
    event_type: string;
    model_used: string;
    provider: string;
    is_rollup: number;
    fallback_used: boolean;
    total_requests: number;
    status_2xx: number;
    errors_4xx: number;
    errors_5xx: number;
    served: number;
    fallback_rescues: number;
    retried_503s: number;
    last_error_at: string;
    latency_p50_ms: number | null;
    latency_p95_ms: number | null;
    avg_latency_ms: number | null;
    last_request_at: string;
    tokens_per_second: number | null;
}

export interface ModelStatusResponse {
    meta: { name: string; type: string }[];
    data: ModelStatusRow[];
    rows: number;
    statistics?: { elapsed: number; rows_read: number; bytes_read: number };
}

export interface ModelInfo {
    /** Fields added by the model registry pass through without an SDK release. */
    [key: string]: unknown;
    id?: string;
    name: string;
    /** Display name. Present on registry endpoints (/models, /text/models, …); absent on OpenAI-compatible /v1/models. */
    title?: string;
    category?: ModelCategory;
    /** Human-readable model publisher, not the inference provider. Replaces brand. */
    publisher?: string;
    description?: string;
    aliases?: string[];
    community?: boolean;
    health?: {
        status: "healthy" | "degraded" | "down" | "unknown";
        success_rate: number | null;
        requests: number;
    };
    agent?: boolean;
    base_model?: string;
    input_modalities?: ModelInputModality[];
    /** Verified output formats. Omission means unspecified. */
    output_formats?: Record<
        string,
        {
            /** Default is returned without output_format. Native is the model's only output. Selectable formats require output_format. */
            mode: "default" | "native" | "selectable";
            input_modalities: ModelInputModality[];
            frame_defaults?: { frame_count: number; frame_duration_ms: number };
        }
    >;
    output_modalities?: ModelOutputModality[];
    /** Safety checks the gateway always applies to text input; callers cannot disable them. */
    required_safety?: string[];
    video_capabilities?: VideoCapability[];
    resolutions?: string[];
    /** Selectable `aspectRatio` values. An empty list means source-controlled. Omission means unspecified. Other inputs may be mapped to these shapes. */
    aspect_ratios?: string[];
    /** The only width×height values the model accepts, as `WxH`; the first is the default. Omission means unspecified. */
    sizes?: string[];
    min_duration?: number;
    max_duration?: number;
    default_duration?: number;
    allowed_durations?: number[];
    duration_step?: number;
    /** For video, limits reference_images only. Read start_frame and end_frame in video_capabilities for keyframes. */
    max_reference_images?: number;
    /** With keyframes, "all" excludes all references and "images" excludes only reference_images. */
    frame_conflicts?: "all" | "images";
    max_reference_videos?: number;
    max_reference_audios?: number;
    /** Verified provider limits on input audio. Omission means unspecified. */
    audio_input_constraints?: {
        min_seconds?: number;
        max_seconds?: number;
        max_total_seconds?: number;
        /** Reference audio must come with a reference image or video. */
        requires_reference_visual?: boolean;
    };
    /** Omission means unspecified. An empty array means neither is accepted. */
    transcription_options?: ("language" | "prompt")[];
    capabilities?: ModelCapability[];
    tools?: boolean;
    vision?: boolean;
    audio?: boolean;
    reasoning?: boolean;
    uncensored?: boolean;
    voices?: string[];
    maxInputChars?: number;
    context_length?: number;
    supported_endpoints?: string[];
    supportsSystemMessages?: boolean;
    is_specialized?: boolean;
    /** True when only the paid balance can be spent on this model; false when the Quest balance also works. */
    paid_only: boolean;
    pricing?: Record<string, string> & { currency: "pollen" };
}

// ============================================================================
// Device Flow (OAuth)
// ============================================================================

/** Raw response from POST /api/device/code */
export interface DeviceCodeResponse {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
}

/** Raw response from POST /api/device/token (polling) */
export interface DeviceTokenResponse {
    access_token?: string;
    error?: string;
    error_description?: string;
}

/** Options for starting device flow */
export interface AuthorizeDeviceOptions extends RequestOptions {
    /** OAuth client ID. Defaults to the public polli CLI client. */
    clientId?: string;
    /** Space-separated scope string (default: "generate keys usage") */
    scope?: string;
    /** Authorization host (defaults to https://enter.pollinations.ai) */
    authBaseUrl?: string;
}

/**
 * Handle returned by `authorizeDevice()` — surfaces the user-facing
 * verification URL/code, and exposes `poll()` to block until approval.
 */
export interface DeviceAuthorization {
    /** Short code the user types in the verification page */
    userCode: string;
    /** URL to open in a browser (includes the user code as a query param) */
    verificationUri: string;
    /** When the device code expires and polling must stop */
    expiresAt: Date;
    /** Block until the user approves. Resolves with an access token or throws. */
    poll(): Promise<string>;
}

/** User identity returned by GET /api/device/userinfo */
export interface UserInfo {
    sub?: string;
    name?: string;
    email?: string;
    picture?: string;
    preferred_username?: string;
    githubUsername?: string;
    [key: string]: unknown;
}

// ============================================================================
// Image Generation (OpenAI-compatible POST /v1/images/generations)
// ============================================================================

/** Options for POST /v1/images/generations */
export interface ImageGenerateV1Options extends RequestOptions {
    /** Image model to use (server default: 'black-forest-labs/flux.1-schnell') */
    model?: ImageModel;
    /** Size string like "1024x1024". Alternative to width + height. */
    size?: string;
    /** Image width in pixels (converted to `size` when both dimensions provided) */
    width?: number;
    /** Image height in pixels */
    height?: number;
    /** Response format (default: server decides — usually b64_json) */
    responseFormat?: "url" | "b64_json";
    /** Reasoning mode for supported image models. Booleans are accepted for backward compatibility. */
    reasoning?: boolean | ImageReasoningMode;
    /** Seed for reproducible generation */
    seed?: number;
    /** Output quality */
    quality?: ImageQuality;
}

// ============================================================================
// Error Types
// ============================================================================

/** API error details */
export interface PollinationsErrorDetails {
    code:
        | "BAD_REQUEST"
        | "UNAUTHORIZED"
        | "INSUFFICIENT_BALANCE"
        | "PERMISSION_DENIED"
        | "INTERNAL_ERROR"
        | string;
    message: string;
    timestamp: string;
    details?: Record<string, unknown>;
    requestId?: string;
}

/** Pollinations SDK Error */
export class PollinationsError extends Error {
    code: string;
    status: number;
    details?: Record<string, unknown>;
    requestId?: string;
    /** Retry-After header value in seconds */
    retryAfter?: number;

    constructor(
        message: string,
        code: string,
        status: number,
        details?: Record<string, unknown>,
        requestId?: string,
        retryAfter?: number,
    ) {
        super(message);
        this.name = "PollinationsError";
        this.code = code;
        this.status = status;
        this.details = details;
        this.requestId = requestId;
        this.retryAfter = retryAfter;
    }
}
