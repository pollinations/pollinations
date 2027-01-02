import { UpstreamError } from "@shared/error.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    createAudioSecondsUsage,
} from "@shared/registry/usage-headers.ts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";
import { fallbackCandidates, withModelFallbackResponse } from "../fallback.ts";
import { sleep } from "../image/util.ts";
import { fetchUpstream } from "../image/utils/fetchUpstream.ts";
import {
    PROVIDER_JOB_TIMEOUT_MS,
    type ProviderJob,
} from "../middleware/generation-deduplication.ts";
import { absorbProviderCost } from "../model3d/modelUtils.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import { streamForm, streamParts } from "../utils/stream-form.ts";
import { type CleanAudio, cleanAudio } from "./clean-audio.ts";
import { audioUploadCost } from "./stem-separation.ts";

export const DUBBING_MODEL = "elevenlabs/dubbing-v2.5";
/** The one coordinator object that keeps `dubbing_review`. */
export const DUBBING_GUARD = "elevenlabs:dubbing";
const ENDPOINT = "https://api.elevenlabs.io/v1/dubbing/project";
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
// Cloudflare refuses bodies over 100 MiB sent by a Durable Object. Decoded
// 48 kHz stereo passes that after four and a half minutes.
const MAX_DIRECT_BYTES = 90 * 1024 * 1024;
// Ten minutes, plus the silence MP3 encoders add at the ends.
const MAX_SECONDS = 600.1;
const POLL_INTERVAL_MS = 3_000;
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 4 * 60_000;
const CLEANUP_KEY = "dubbing-cleanup";
// Leave ample time for a running job to finish before sweeping orphans.
const CLEANUP_AGE_MS = 25 * 60 * 60_000;
const referencePrefix = (environment: string) =>
    `pollinations:dubbing:${environment}:`;

export type DubbingInput = {
    audio: CleanAudio;
    targetLanguage: string;
    downloadSeconds?: number;
};

type DubbingError = { code: string; message: string } | null;
type Project = {
    project_id: string;
    status: string;
    reference?: string | null;
    media?: { duration_s?: number | null } | null;
    language_ids: string[];
    error?: DubbingError;
};
type Language = {
    status: string;
    outputs?: { lossless_audio?: string | null } | null;
    error?: DubbingError;
};

function refuse(message: string): never {
    throw new UpstreamError(400, { message });
}

/**
 * Sets what a voice changer attempt sets aside. Dubbing checks its request and
 * measures the audio here, before any money is held or the provider is called.
 */
export const voiceChangerCost = createMiddleware<Env>(async (c, next) => {
    const form = c.get("formData");
    const targetLanguage = form?.get("target_language");
    if (
        !fallbackCandidates(c.var.model).some(({ id }) => id === DUBBING_MODEL)
    ) {
        if (targetLanguage)
            refuse(`target_language requires the ${DUBBING_MODEL} model.`);
        return audioUploadCost(c, next);
    }
    // No other model accepts these fields, so a list could never fall back.
    if (c.var.model.requested.includes(","))
        refuse(`${DUBBING_MODEL} cannot be combined with other models.`);
    if (typeof targetLanguage !== "string" || !targetLanguage)
        refuse(
            `${DUBBING_MODEL} requires target_language, such as es or pt-BR.`,
        );
    for (const field of ["voice", "mode"])
        if (form?.get(field))
            refuse(
                `${DUBBING_MODEL} keeps the original voices and takes no ${field}.`,
            );
    const format = form?.get("response_format");
    if (format && format !== "flac")
        refuse(
            `${DUBBING_MODEL} returns flac. Remove response_format or set it to flac.`,
        );
    const file = form?.get("file") ?? form?.get("audio");
    if (!(file instanceof File)) refuse("Missing required audio file.");
    if (file.size > MAX_UPLOAD_BYTES)
        throw new UpstreamError(413, {
            message: "Source audio must be 50 MB or smaller.",
        });

    const audio = await cleanAudio(file, MAX_SECONDS);
    const priceCap = calculateUsageBilling({
        model: DUBBING_MODEL,
        usage: createAudioSecondsUsage(audio.seconds),
        servedBy: c.var.model.definition,
    }).price.totalPrice;
    c.set("dubbing", { audio, targetLanguage });
    c.var.track.dubbingPriceCap = priceCap;
    c.set("attemptCost", () => priceCap);
    await next();
});

async function saveDub(c: Context<Env>, job?: ProviderJob) {
    const execution = c.var.generationExecution;
    if (!execution?.updateProviderJob) return;
    if (
        !(await execution
            .updateProviderJob(execution.providerJob?.id, job)
            .catch(() => false))
    ) {
        // Only the active step may release the hold or bill.
        c.var.track.detachedExecutionTracked = true;
        throw new UpstreamError(503, { message: "Dubbing step interrupted." });
    }
    execution.providerJob = job;
}

// Keep the purchase through the Media write. Once stored, use normal billing.
export const finishDub = createMiddleware<Env>(async (c, next) => {
    await next();
    const input = c.get("dubbing");
    const job = c.var.generationExecution?.providerJob;
    if (!input || !job || c.var.track.detachedExecutionTracked) return;
    if (!c.res.ok && input.downloadSeconds !== undefined) {
        // Only the final outcome should report the cost.
        if (job.dubSeconds !== input.downloadSeconds)
            await saveDub(c, { ...job, dubSeconds: input.downloadSeconds });
        c.var.track.detachedExecutionTracked = true;
        return;
    }
    await saveDub(c);
});

export async function handleDubbing(
    c: Context<Env>,
    input: DubbingInput,
): Promise<Response> {
    const apiKey = c.env.ELEVENLABS_API_KEY;
    if (!apiKey)
        throw new UpstreamError(500, { message: "Dubbing is not configured." });
    // A resumed run already paid for its dub and still has its hold.
    const resumed = c.var.generationExecution?.providerJob;
    if (resumed?.hold) c.set("walletHold", resumed.hold);
    return withModelFallbackResponse(
        c.var.model,
        async ({ id }) => {
            const run = () => createDub(c, apiKey, input);
            const dub =
                resumed?.dubSeconds !== undefined
                    ? await absorbProviderCost(
                          createAudioSecondsUsage(resumed.dubSeconds),
                          undefined,
                          run,
                      )
                    : await run();
            input.downloadSeconds = dub.seconds;
            const response = dub.url
                ? await fetchUpstream(dub.url, {
                      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
                      errorLabel: "Failed to download the ElevenLabs dub",
                  })
                : undefined;
            const length = Number(response?.headers.get("content-length"));
            if (!response?.body || !length)
                throw UpstreamError.fromProvider(502, {
                    message: "ElevenLabs returned no dubbed audio.",
                });
            c.set("generationMediaStream", { body: response.body, length });
            return new Response(null, {
                headers: {
                    "Content-Type": "audio/flac",
                    ...buildUsageHeaders(
                        id,
                        createAudioSecondsUsage(dub.seconds),
                    ),
                },
            });
        },
        c.var.track.attempts,
        async (candidate) => {
            if (!resumed) await requireModelAttemptAccess(c, candidate);
        },
        () => false,
    );
}

/**
 * Creating a project buys the dub, so it happens once: its ids are saved
 * right away, and a resumed run or a broken download returns to it.
 */
async function createDub(
    c: Context<Env>,
    apiKey: string,
    { audio, targetLanguage }: DubbingInput,
) {
    const log = c.get("log").getChild("dubbing");
    const headers = { "xi-api-key": apiKey };
    const execution = c.var.generationExecution;
    // Keep the provider's last reported duration even if a later poll omits it.
    let seconds = execution?.providerJob?.dubSeconds ?? audio.seconds;
    let logged = false;
    /** Both lengths, if ElevenLabs measured more audio than we counted. */
    const overrunOf = (project: Project): string | undefined => {
        seconds = project.media?.duration_s || seconds;
        if (seconds <= audio.seconds + 0.1) return;
        const details = {
            reported: seconds,
            measured: audio.seconds,
            projectId: project.project_id,
        };
        if (!logged)
            log.error(
                "ElevenLabs reported {reported} s for audio measured as {measured} s. Pausing new dubs.",
                details,
            );
        logged = true;
        return JSON.stringify(details);
    };
    let saved = execution?.providerJob?.id;
    if (!saved) {
        const project = await createProject(
            c.env,
            headers,
            audio,
            targetLanguage,
            c.get("requestId"),
        );
        saved = `${project.project_id}/${project.language_ids[0]}`;
        await saveDub(c, {
            id: saved,
            model: DUBBING_MODEL,
            hold: c.var.walletHold,
            overrun: overrunOf(project),
        });
    }
    const [projectId, languageId] = saved.split("/");
    const projectUrl = `${ENDPOINT}/${projectId}`;

    const read = async <T>(url: string): Promise<T> =>
        (
            await fetchUpstream(url, {
                headers,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                errorLabel: "ElevenLabs dubbing status check failed",
            })
        ).json();
    const readLanguage = () =>
        read<Language>(`${projectUrl}/language/${languageId}`);

    const deadline =
        (execution?.admittedAt ?? Date.now()) + PROVIDER_JOB_TIMEOUT_MS;
    while (true) {
        if (Date.now() >= deadline) {
            if (execution?.providerJob?.dubSeconds !== undefined)
                throw new UpstreamError(503, {
                    message: "Could not deliver the completed dub.",
                });
            throw UpstreamError.fromProvider(504, {
                message: "ElevenLabs dubbing timed out.",
            });
        }
        await sleep(POLL_INTERVAL_MS);
        const [project, language] = await Promise.all([
            read<Project>(projectUrl),
            readLanguage(),
        ]).catch((error: unknown) => {
            // The dub keeps running and is charged, so only a definite
            // refusal ends the wait.
            if (isDefiniteRefusal(error)) throw error;
            return [];
        });
        if (!project || !language) continue;
        const overrun = overrunOf(project);
        if (overrun && execution?.providerJob)
            await saveDub(c, { ...execution.providerJob, overrun });
        const failed =
            ["failed", "rejected"].includes(project.status) ||
            language.status === "failed";
        if (failed) {
            // The language only says that its project failed.
            const error = project.error ?? language.error;
            throw UpstreamError.fromProvider(
                project.status === "rejected" ||
                    (error?.code.startsWith("source_") &&
                        // The link is ours, not the caller's.
                        error.code !== "source_download_failed")
                    ? 400
                    : 502,
                { message: error?.message ?? "ElevenLabs dubbing failed." },
            );
        }
        if (language.status === "completed")
            return { url: language.outputs?.lossless_audio, seconds };
    }
}

/** Copies the guard's state to KV, where Infra Watch reads it for its alert. */
export async function reportDubbingReview(
    env: Pick<CloudflareBindings, "KV" | "GENERATION_COORDINATOR">,
): Promise<void> {
    const review =
        await env.GENERATION_COORDINATOR.getByName(
            DUBBING_GUARD,
        ).dubbingReview();
    await env.KV.put("dubbing-review", JSON.stringify(review));
}

/**
 * A project keeps the caller's recording until it is deleted. The coordinator
 * calls this once the dub is billed or failed, and again until it is gone.
 */
export async function deleteDub(
    apiKey: string,
    saved: string,
): Promise<boolean> {
    try {
        const response = await fetch(`${ENDPOINT}/${saved.split("/")[0]}`, {
            method: "DELETE",
            headers: { "xi-api-key": apiKey },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        return response.ok || response.status === 404;
    } catch {
        return false;
    }
}

function isDefiniteRefusal(error: unknown): boolean {
    const status =
        error instanceof UpstreamError ? (error.upstreamStatus ?? 502) : 502;
    return status < 500 && status !== 408 && status !== 429;
}

/** ElevenLabs nests the reason, such as an unknown language, under `detail`. */
function withReason(error: unknown): unknown {
    if (!(error instanceof UpstreamError) || error.upstreamStatus !== 400)
        return error;
    try {
        const { detail } = JSON.parse(error.responseBody ?? "");
        return typeof detail?.message === "string"
            ? UpstreamError.fromProvider(400, { message: detail.message })
            : error;
    } catch {
        return error;
    }
}

async function refuseWhilePaused(
    env: Pick<CloudflareBindings, "GENERATION_COORDINATOR">,
): Promise<void> {
    const guard = env.GENERATION_COORDINATOR.getByName(DUBBING_GUARD);
    if ((await guard.dubbingReview()).paused)
        throw new UpstreamError(503, {
            message: "New dubs are temporarily paused.",
        });
}

async function createProject(
    env: Pick<
        CloudflareBindings,
        "GENERATION_COORDINATOR" | "MEDIA" | "KV" | "ENVIRONMENT"
    >,
    headers: Record<string, string>,
    audio: CleanAudio,
    targetLanguage: string,
    requestId: string,
): Promise<Project> {
    // Another workspace user can copy a project reference.
    // Leave proof before buying, even if we never receive the project ID.
    const reference = referencePrefix(env.ENVIRONMENT) + requestId;
    await env.KV.put(reference, String(Date.now()), {
        expirationTtl: 30 * 86400,
    });
    await refuseWhilePaused(env);
    let source: [string, string | CleanAudio] = ["file", audio];
    if (audio.size > MAX_DIRECT_BYTES) {
        // Like other models' large inputs, a large file is fetched from Media,
        // which deletes it after two days. The random ID keeps the link private.
        const url = await env.MEDIA.storeInput(
            `i_${(crypto.randomUUID() + crypto.randomUUID()).replaceAll("-", "")}`,
            streamParts([audio]),
            audio.size,
            audio.type,
        );
        source = ["source_url", url];
        await refuseWhilePaused(env);
    }
    const { body, contentType } = streamForm([
        ["model_id", "dubbing_v2.5"],
        ["target_language", targetLanguage],
        ["reference", reference],
        source,
    ]);
    try {
        const response = await fetchUpstream(ENDPOINT, {
            method: "POST",
            headers: { ...headers, "Content-Type": contentType },
            body,
            signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
            errorLabel: "ElevenLabs dubbing failed",
        });
        return await response.json();
    } catch (error) {
        if (isDefiniteRefusal(error)) throw withReason(error);
        // The answer was lost, but the project may exist and be charged.
        await sleep(POLL_INTERVAL_MS);
        const project = await findProject(headers, reference).catch(
            () => undefined,
        );
        if (!project) throw error;
        return project;
    }
}

async function listProjects(headers: Record<string, string>, cursor?: string) {
    const url = new URL(ENDPOINT);
    url.searchParams.set("page_size", "100");
    if (cursor) url.searchParams.set("cursor", cursor);
    const response = await fetchUpstream(url.href, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.json<{
        projects: {
            project_id: string;
            reference?: string | null;
            created_at: string;
        }[];
        next_cursor?: string | null;
    }>();
}

async function findProject(
    headers: Record<string, string>,
    reference: string,
): Promise<Project | undefined> {
    // Newest first. Only a single project lists its languages.
    const { projects } = await listProjects(headers);
    const found = projects.find((project) => project.reference === reference);
    if (!found) return;
    const response = await fetchUpstream(`${ENDPOINT}/${found.project_id}`, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    return response.json();
}

/** One page per scheduled run. Retry leftovers on the next pass. */
export async function cleanupDubs(
    env: Pick<CloudflareBindings, "ENVIRONMENT" | "KV" | "ELEVENLABS_API_KEY">,
    now: number,
) {
    const key = env.ELEVENLABS_API_KEY;
    if (!key) return;
    // Leave room for the last request and save progress before the next tick.
    const stopAt = Date.now() + 3 * 60_000 - REQUEST_TIMEOUT_MS;
    type Position = { cursor?: string; offset?: number };
    const state = await env.KV.get<
        Position & { failed?: boolean; alert: boolean }
    >(CLEANUP_KEY, "json");
    const prefix = referencePrefix(env.ENVIRONMENT);
    let failed = state?.failed ?? false;
    let next: Position | undefined;
    try {
        const page = await listProjects({ "xi-api-key": key }, state?.cursor);
        for (let i = state?.offset ?? 0; i < page.projects.length; i++) {
            if (Date.now() >= stopAt) {
                // A slow first batch must not starve the rest of the page.
                next = { cursor: state?.cursor, offset: i };
                failed = true;
                break;
            }
            const { project_id, reference, created_at } = page.projects[i];
            if (!reference?.startsWith(prefix)) continue;
            const created = Date.parse(created_at);
            if (now - created < CLEANUP_AGE_MS) continue;
            // Keep unverified projects for manual review, even after KV expiry.
            if (
                !Number.isFinite(created) ||
                reference.length !== prefix.length + 36 ||
                typeof project_id !== "string" ||
                !/^[a-zA-Z0-9_-]+$/.test(project_id)
            ) {
                failed = true;
                continue;
            }
            const started = Number(await env.KV.get(reference));
            // Allow time for the five-minute upload and clock skew.
            const verified =
                started > 0 && Math.abs(started - created) < 15 * 60_000;
            if (!verified || !(await deleteDub(key, project_id))) failed = true;
        }
        if (!next && page.next_cursor) next = { cursor: page.next_cursor };
    } catch {
        failed = true;
    }
    // Clear an existing alert only after a full successful pass.
    await env.KV.put(
        CLEANUP_KEY,
        JSON.stringify(
            next
                ? { ...next, failed, alert: failed || !!state?.alert }
                : { alert: failed },
        ),
    );
}
