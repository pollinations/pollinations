/**
 * Pollinations SDK
 *
 * The easiest way to add AI to your app.
 * Images, text, audio, video - all in one package.
 *
 * @example
 * ```ts
 * import { generateImage, generateText } from '@pollinations/sdk';
 *
 * const image = await generateImage('a cat in space');
 * await image.saveToFile('cat.png');
 *
 * const text = await generateText('why is the sky blue?');
 * ```
 */

// Main client class
export { Pollinations } from "./client.js";
export { isOutageError } from "./error-response.js";
// Extra utilities
export {
    type AudioResponseExt,
    type ChatResponseExt,
    // Extended response types with helpers
    type ImageResponseExt,
    type VideoResponseExt,
    wrapAudioResponse,
    wrapChatResponse,
    // Response wrappers (for advanced use)
    wrapImageResponse,
    wrapVideoResponse,
} from "./extras.js";
// Helper functions
export {
    authorizeDevice,
    authorizeUrl,
    chat,
    chatStream,
    configure,
    createKey,
    decision,
    deleteSite,
    deploySite,
    editImage,
    embeddings,
    generateAudio,
    generateImage,
    generateText,
    generateTextStream,
    generateVideo,
    getBalance,
    getDailyUsage,
    getKeyUsage,
    getModels,
    getProfile,
    getUsage,
    imageGenerate,
    imageUrl,
    listKeys,
    listSites,
    resetClient,
    responses,
    responsesStream,
    revokeKey,
    transcribe,
    upload,
    userInfo,
    validateKey,
    videoUrl,
} from "./helpers.js";
export {
    type FetchModelCatalogOptions,
    fetchModelCatalog,
    type ModelCatalog,
} from "./models.js";
// Realtime sessions
export {
    base64ToPcm16,
    connectRealtime,
    DEFAULT_REALTIME_MODEL,
    pcm16ToBase64,
    type RealtimeEvent,
    type RealtimeOptions,
    type RealtimeSession,
} from "./realtime.js";
// Export all types
export type {
    AccountBalance,
    AccountKey,
    AccountPermission,
    AccountProfile,
    AccountQuest,
    AccountQuestReward,
    AccountQuestsResponse,
    AudioBinaryResponse,
    AudioContentPart,
    AudioFormat,
    AudioGenerateOptions,
    // Audio
    AudioModel,
    AudioResponse,
    AudioSpeechOptions,
    AudioSpeechWithTimestampsOptions,
    AudioSpeechWithTimestampsResponse,
    AudioTransformOptions,
    AudioVoice,
    AuthorizeDeviceOptions,
    AuthorizeOptions,
    BuiltInToolType,
    ChatChoice,
    ChatOptions,
    ChatResponse,
    ChatRouting,
    ChatRoutingCapability,
    ChatStreamChunk,
    ChoiceAnswer,
    ChoiceQuestion,
    CompletionUsage,
    CreatedKey,
    CreateKeyOptions,
    DailyUsageOptions,
    DailyUsageRecord,
    DailyUsageResponse,
    DecisionAnswer,
    DecisionContent,
    DecisionOptions,
    DecisionQuestion,
    DecisionResponse,
    DecisionUsage,
    DeveloperEarningsResponse,
    DeveloperEarningsRow,
    DeviceAuthorization,
    DeviceCodeResponse,
    DeviceTokenResponse,
    EarningsOptions,
    Embedding,
    EmbeddingContentPart,
    EmbeddingInput,
    EmbeddingModel,
    EmbeddingsOptions,
    EmbeddingsResponse,
    EmbeddingTaskType,
    EmbeddingUsage,
    FileContentPart,
    FunctionDefinition,
    ImageContentPart,
    ImageEditOptions,
    ImageGenerateOptions,
    ImageGenerateV1Options,
    // Image
    ImageModel,
    ImageQuality,
    ImageReasoningMode,
    ImageResponse,
    JsonSchema,
    KeyAccountPermission,
    KeyInfo,
    KeyUsageOptions,
    MediaJobResult,
    MediaJobStatus,
    MediaJobSubmission,
    Message,
    MessageContent,
    MessageContentPart,
    MessageRole,
    Model3dGenerateOptions,
    Model3dResponse,
    // Models
    ModelCapability,
    ModelCategory,
    ModelInfo,
    ModelInputModality,
    ModelKind,
    ModelOutputModality,
    ModelStatusOptions,
    ModelStatusResponse,
    ModelStatusRow,
    NoulAnswer,
    NoulQuestion,
    // Config
    PollinationsConfig,
    // Errors
    PollinationsErrorDetails,
    RequestOptions,
    ResponseFormat,
    // Responses
    ResponsesEvent,
    ResponsesFunctionCall,
    ResponsesFunctionCallOutput,
    ResponsesFunctionTool,
    ResponsesInputItem,
    ResponsesInputMessage,
    ResponsesOptions,
    ResponsesOutputItem,
    ResponsesOutputMessage,
    ResponsesReasoning,
    ResponsesResult,
    ResponsesUsage,
    ScoreAnswer,
    ScoreQuestion,
    Site,
    SiteFile,
    SitesResponse,
    SpeechAlignment,
    SpeechWordTiming,
    StemSeparationOptions,
    TextContentPart,
    TextGenerateOptions,
    // Text
    TextModel,
    Tool,
    ToolCall,
    TranscribeOptions,
    TranscriptionDiarizedResponse,
    TranscriptionModel,
    TranscriptionResponse,
    TranscriptionResponseFormat,
    TranscriptionVerboseResponse,
    UploadOptions,
    UploadResponse,
    UsageOptions,
    UsageRecord,
    UsageResponse,
    UserInfo,
    VideoCapability,
    VideoContentPart,
    VideoGenerateOptions,
    // Video
    VideoModel,
    VideoResponse,
} from "./types.js";
// Export runtime constants and the error class
export { CHAT_ROUTING_CAPABILITIES, PollinationsError } from "./types.js";
