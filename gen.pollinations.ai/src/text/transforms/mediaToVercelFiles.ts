import { validateUserMediaUrl } from "@shared/user-media-url.ts";
import type { TransformFn } from "../types.ts";
import { inputAudioToFireworks } from "./inputAudioToFireworks.ts";

/** Vercel Chat Completions carries audio and video as file attachments. */
export const mediaToVercelFiles: TransformFn = (messages, options) => ({
    messages: inputAudioToFireworks(messages, options).messages.map(
        (message) => {
            if (!Array.isArray(message.content)) return message;
            return {
                ...message,
                content: message.content.map((part) => {
                    const media = part as {
                        type?: string;
                        audio_url?: { url: string };
                        video_url?: { url: string; mime_type?: string };
                    } | null;
                    const url =
                        media?.type === "audio_url"
                            ? media.audio_url?.url
                            : media?.type === "video_url"
                              ? media.video_url?.url
                              : undefined;
                    if (!url) return part;
                    // Vercel fetches file_data server-side, so the platform
                    // URL policy applies to these parts exactly as it does to
                    // image URLs on the same route (imageUrlToBase64Transform
                    // inlines images for the same reason). data: URIs are
                    // already self-contained and pass through.
                    if (
                        !url.startsWith("data:") &&
                        !validateUserMediaUrl(url).ok
                    ) {
                        return {
                            type: "text",
                            text: `The ${media?.type} part was rejected: its URL is not an allowed public media URL.`,
                        };
                    }
                    return {
                        type: "file",
                        file: {
                            file_data: url,
                            filename:
                                media?.type === "video_url"
                                    ? "video.mp4"
                                    : "audio.wav",
                        },
                    };
                }),
            };
        },
    ),
    options,
});
