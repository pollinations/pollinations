import type { Logger } from "@logtape/logtape";
import { ensureUpstreamOk, UpstreamError } from "@shared/error.ts";
import { sleep } from "@/image/util.ts";
import { arrayBufferToBase64 } from "@/util.ts";

const CUSTOMIZATION_ENDPOINT =
    "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/customization";
const MAX_CLIP_BYTES = 10 * 1024 * 1024;
// Voices were ready 15-25 seconds after creation in tests.
const READY_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 2_000;
const DELETE_ATTEMPTS = 3;
const DELETE_TIMEOUT_MS = 10_000;

/** Provider errors are logged in full, so take the voice ID or clip out of them. */
export async function ensureCloneOk(
    response: Response,
    endpoint: string,
    secret: string,
): Promise<Response> {
    if (response.ok) return response;
    const body = (await response.text()).replaceAll(secret, "reference_audio");
    return ensureUpstreamOk(new Response(body, response), endpoint);
}

/** Creates a voice from the clip, runs `speak` with it and always deletes it. */
export async function withClonedVoice<T>(
    opts: { targetModel: string; clip: File; apiKey: string; log: Logger },
    speak: (voiceId: string) => Promise<T>,
): Promise<T> {
    const { targetModel, clip, apiKey, log } = opts;
    if (clip.size > MAX_CLIP_BYTES) {
        throw new UpstreamError(400, {
            message: "reference_audio must be 10 MB or smaller for this model.",
        });
    }

    const customize = (input: Record<string, unknown>, signal?: AbortSignal) =>
        fetch(CUSTOMIZATION_ENDPOINT, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${apiKey}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ model: "voice-enrollment", input }),
            signal,
        });

    const audio = `data:${clip.type};base64,${arrayBufferToBase64(await clip.arrayBuffer())}`;
    const created = await ensureCloneOk(
        await customize({
            action: "create_voice",
            target_model: targetModel,
            prefix: "tmp",
            max_prompt_audio_length: 20,
            audio,
        }),
        CUSTOMIZATION_ENDPOINT,
        audio,
    );
    const voiceId = (
        (await created.json()) as { output?: { voice_id?: string } }
    ).output?.voice_id;
    if (!voiceId) {
        throw new UpstreamError(502, {
            message: "Voice cloning returned no voice.",
        });
    }

    try {
        const deadline = Date.now() + READY_TIMEOUT_MS;
        while (true) {
            const response = await ensureCloneOk(
                await customize({ action: "query_voice", voice_id: voiceId }),
                CUSTOMIZATION_ENDPOINT,
                voiceId,
            );
            const status = (
                (await response.json()) as { output?: { status?: string } }
            ).output?.status;
            if (status === "OK") break;
            if (status === "UNDEPLOYED") {
                throw new UpstreamError(400, {
                    message:
                        "The provider rejected reference_audio. Use 10-20 seconds of clear speech from one speaker.",
                });
            }
            if (Date.now() > deadline) {
                throw new UpstreamError(504, {
                    message: "Voice cloning timed out. Try again.",
                });
            }
            await sleep(POLL_INTERVAL_MS);
        }
        return await speak(voiceId);
    } finally {
        await deleteVoice();
    }

    async function deleteVoice() {
        for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
            const status = await customize(
                { action: "delete_voice", voice_id: voiceId },
                AbortSignal.timeout(DELETE_TIMEOUT_MS),
            ).then(
                (response) => response.status,
                () => 0,
            );
            if (status === 200) return;
            log.error(
                "Cloned voice deletion failed: attempt={attempt}, status={status}",
                { attempt, status },
            );
            if (attempt < DELETE_ATTEMPTS) await sleep(POLL_INTERVAL_MS);
        }
    }
}
