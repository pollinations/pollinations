import { validateUserMediaUrl } from "@shared/user-media-url.ts";
import type {
    ChatMessage,
    TransformOptions,
    TransformResult,
} from "../types.js";

/** Convert OpenAI input_audio parts to Fireworks' audio_url request shape. */
export function inputAudioToFireworks(
    messages: ChatMessage[],
    options: TransformOptions,
): TransformResult {
    return {
        messages: messages.map((message) => {
            if (!Array.isArray(message.content)) return message;

            const content = message.content.map((part) => {
                const record = part as Record<string, unknown> | null;
                const inputAudio = record?.input_audio as
                    | Record<string, unknown>
                    | undefined;
                const data = inputAudio?.data;
                const format = inputAudio?.format;
                if (
                    record?.type !== "input_audio" ||
                    typeof data !== "string" ||
                    typeof format !== "string"
                ) {
                    return part;
                }
                // A URL in the base64 `data` field is only forwarded when it
                // is our own media host or a data: URI; other HTTP(S) URLs
                // must pass the platform URL policy before Fireworks fetches
                // them server-side.
                if (
                    data.startsWith("https://") &&
                    !data.startsWith("https://media.pollinations.ai/") &&
                    !validateUserMediaUrl(data).ok
                ) {
                    return {
                        type: "text",
                        text: "The input_audio part was rejected: its URL is not an allowed public media URL.",
                    };
                }
                return {
                    type: "audio_url",
                    audio_url: {
                        url: data.startsWith("https://media.pollinations.ai/")
                            ? data
                            : data.startsWith("data:audio/")
                              ? data
                              : `data:audio/${format === "opus" ? "ogg" : format};base64,${data}`,
                    },
                };
            });

            return { ...message, content };
        }),
        options,
    };
}
