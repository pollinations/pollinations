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
const RATE_LIMIT_ATTEMPTS = 4;
const DELETE_ATTEMPTS = 3;
const DELETE_TIMEOUT_MS = 10_000;
/** Marks our temporary voices; the provider allows 10 letters and digits. */
const VOICE_PREFIX = "polliclone";
/** Far longer than any request needs its voice. */
const LEFTOVER_AGE_MS = 60 * 60 * 1000;

const customize = (
    apiKey: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
) =>
    fetch(CUSTOMIZATION_ENDPOINT, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ model: "voice-enrollment", input }),
        signal,
    });

/** Returns the HTTP status, or 0 when the provider did not answer. */
const deleteVoice = (apiKey: string, voiceId: string): Promise<number> =>
    customize(
        apiKey,
        { action: "delete_voice", voice_id: voiceId },
        AbortSignal.timeout(DELETE_TIMEOUT_MS),
    ).then(
        (response) => response.status,
        () => 0,
    );

/** The provider takes about 3 requests a second per model and refuses bursts. */
export async function retryRateLimit(
    send: () => Promise<Response>,
): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
        const response = await send();
        if (response.status !== 429 || attempt === RATE_LIMIT_ATTEMPTS)
            return response;
        await response.body?.cancel();
        await sleep((attempt + Math.random()) * 1000);
    }
}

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

    const audio = `data:${clip.type};base64,${arrayBufferToBase64(await clip.arrayBuffer())}`;
    const created = await ensureCloneOk(
        await retryRateLimit(() =>
            customize(apiKey, {
                action: "create_voice",
                target_model: targetModel,
                prefix: VOICE_PREFIX,
                max_prompt_audio_length: 20,
                audio,
            }),
        ),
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
                await retryRateLimit(() =>
                    customize(apiKey, {
                        action: "query_voice",
                        voice_id: voiceId,
                    }),
                ),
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
        await deleteWithRetries(voiceId);
    }

    async function deleteWithRetries(id: string) {
        for (let attempt = 1; attempt <= DELETE_ATTEMPTS; attempt++) {
            const status = await deleteVoice(apiKey, id);
            if (status === 200) return;
            log.error(
                "Cloned voice deletion failed: attempt={attempt}, status={status}",
                { attempt, status },
            );
            if (attempt < DELETE_ATTEMPTS) await sleep(POLL_INTERVAL_MS);
        }
    }
}

/** Deletes voices whose request could not: failed deletes or a stopped Worker. */
export async function deleteLeftoverVoices(
    apiKey: string,
    now: number,
): Promise<void> {
    // One page per run is enough; the next run takes the rest.
    const response = await customize(
        apiKey,
        {
            action: "list_voice",
            prefix: VOICE_PREFIX,
            page_index: 0,
            page_size: 100,
        },
        AbortSignal.timeout(DELETE_TIMEOUT_MS),
    );
    if (!response.ok) throw new Error(`Voice list returned ${response.status}`);
    const { output } = (await response.json()) as {
        output?: { voice_list?: { voice_id: string; gmt_create: string }[] };
    };
    // gmt_create has no timezone and came back as UTC+8. Read as UTC, a voice
    // looks 8 hours younger, so leftovers go after 9 hours and never too early.
    const leftovers = (output?.voice_list ?? []).filter(
        (voice) =>
            voice.voice_id.includes(`-${VOICE_PREFIX}-`) &&
            now - Date.parse(`${voice.gmt_create.replace(" ", "T")}Z`) >
                LEFTOVER_AGE_MS,
    );
    let failed = 0;
    for (const { voice_id } of leftovers)
        if ((await deleteVoice(apiKey, voice_id)) !== 200) failed++;
    if (failed) throw new Error(`${failed} voices could not be deleted`);
}
