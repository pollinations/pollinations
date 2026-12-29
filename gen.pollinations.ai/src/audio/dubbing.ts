import { renewWalletHold } from "@shared/billing/wallet-holds.ts";
import { UpstreamError } from "@shared/error.ts";
import { calculateUsageBilling } from "@shared/registry/registry.ts";
import {
    buildUsageHeaders,
    createAudioSecondsUsage,
} from "@shared/registry/usage-headers.ts";
import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { Env } from "../env.ts";
import { fallbackCandidates, withModelFallbackResponse } from "../fallback.ts";
import { sleep } from "../image/util.ts";
import { fetchUpstream } from "../image/utils/fetchUpstream.ts";
import { providerJob, runProviderAttempt } from "../image/utils/providerJob.ts";
import { requireModelAttemptAccess } from "../utils/generation-access.ts";
import { streamForm } from "../utils/stream-form.ts";
import { type CleanAudio, cleanAudio } from "./clean-audio.ts";
import { audioUploadCost } from "./stem-separation.ts";

const MODEL = "elevenlabs/dubbing-v2.5";
const ENDPOINT = "https://api.elevenlabs.io/v1/dubbing/project";
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
// Ten minutes, plus the silence MP3 encoders add at the ends.
const MAX_SECONDS = 600.1;
const POLL_INTERVAL_MS = 3_000;
const REQUEST_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
// Three stalled downloads must fit in one coordinator step.
const DOWNLOAD_TIMEOUT_MS = 4 * 60_000;
// Includes ElevenLabs' queue: it runs three dubs at once for our account.
const MAX_WAIT_MS = 60 * 60_000;
// A hold stops counting after 20 minutes.
const RENEW_HOLD_MS = 5 * 60_000;

export type DubbingInput = { audio: CleanAudio; targetLanguage: string };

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
    if (!fallbackCandidates(c.var.model).some(({ id }) => id === MODEL)) {
        if (targetLanguage)
            refuse(`target_language requires the ${MODEL} model.`);
        return audioUploadCost(c, next);
    }
    // No other model accepts these fields, so a list could never fall back.
    if (c.var.model.requested.includes(","))
        refuse(`${MODEL} cannot be combined with other models.`);
    if (typeof targetLanguage !== "string" || !targetLanguage)
        refuse(`${MODEL} requires target_language, such as es or pt-BR.`);
    for (const field of ["voice", "mode"])
        if (form?.get(field))
            refuse(`${MODEL} keeps the original voices and takes no ${field}.`);
    const format = form?.get("response_format");
    if (format && format !== "flac")
        refuse(
            `${MODEL} returns flac. Remove response_format or set it to flac.`,
        );
    const file = form?.get("file") ?? form?.get("audio");
    if (!(file instanceof File)) refuse("Missing required audio file.");
    if (file.size > MAX_UPLOAD_BYTES)
        throw new UpstreamError(413, {
            message: "Source audio must be 50 MB or smaller.",
        });

    const audio = await cleanAudio(file, MAX_SECONDS);
    c.set("dubbing", { audio, targetLanguage });
    c.set(
        "attemptCost",
        ({ id, definition }) =>
            definition &&
            calculateUsageBilling({
                model: id,
                usage: createAudioSecondsUsage(audio.seconds),
                servedBy: definition,
            }).price.totalPrice,
    );
    await next();
});

export async function handleDubbing(
    c: Context<Env>,
    input: DubbingInput,
): Promise<Response> {
    const apiKey = c.env.ELEVENLABS_API_KEY;
    if (!apiKey)
        throw new UpstreamError(500, { message: "Dubbing is not configured." });
    // A resumed run already paid for its dub and still has its hold.
    const resume = c.var.generationExecution?.providerJob;
    return withModelFallbackResponse(
        c.var.model,
        async ({ id }) => {
            const dub = await runProviderAttempt(c, id, () =>
                createDub(c, apiKey, input),
            );
            c.set("generationMediaStream", {
                body: dub.stream,
                length: dub.length,
                reopen: dub.reopen,
            });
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
            if (resume) c.set("walletHold", resume.hold);
            else await requireModelAttemptAccess(c, candidate);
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
    const job = providerJob.getStore();
    let saved = job?.id;
    if (!saved) {
        const project = await createProject(
            headers,
            audio,
            targetLanguage,
            c.get("requestId"),
        );
        saved = `${project.project_id}/${project.language_ids[0]}`;
        await job?.onSubmitted(saved);
    }
    const [projectId, languageId] = saved.split("/");
    const projectUrl = `${ENDPOINT}/${projectId}`;
    if (job)
        // The project keeps the caller's recording until it is deleted.
        job.onSettled = () =>
            c.executionCtx.waitUntil(
                fetchUpstream(projectUrl, {
                    method: "DELETE",
                    headers,
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                }).catch((error) =>
                    log.error(
                        "Dubbing project {projectId} not deleted: {error}",
                        {
                            projectId,
                            error: String(error),
                        },
                    ),
                ),
            );

    const read = async <T>(url: string): Promise<T> =>
        (
            await fetchUpstream(url, {
                headers,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                errorLabel: "ElevenLabs dubbing status check failed",
            })
        ).json();
    const readDub = () =>
        Promise.all([
            read<Project>(projectUrl),
            read<Language>(`${projectUrl}/language/${languageId}`),
        ]);

    const deadline = (job?.admittedAt ?? Date.now()) + MAX_WAIT_MS;
    let renewed = c.var.generationExecution?.providerJob ? 0 : Date.now();
    let seconds: number | undefined;
    while (seconds === undefined) {
        if (Date.now() >= deadline)
            throw UpstreamError.fromProvider(504, {
                message: "ElevenLabs dubbing timed out.",
            });
        if (Date.now() - renewed >= RENEW_HOLD_MS) {
            renewed = Date.now();
            await renewHold(c).catch((error) =>
                log.error("Dubbing hold not renewed: {error}", {
                    error: String(error),
                }),
            );
        }
        await sleep(POLL_INTERVAL_MS);
        const [project, language] = await readDub().catch((error: unknown) => {
            // The dub keeps running and is charged, so only a definite
            // refusal ends the wait.
            if (isDefiniteRefusal(error)) throw error;
            return [];
        });
        if (!project || !language) continue;
        const failed =
            ["failed", "rejected"].includes(project.status) ||
            language.status === "failed";
        if (failed) {
            // The language only says that its project failed.
            const error = project.error ?? language.error;
            throw UpstreamError.fromProvider(
                project.status === "rejected" ||
                    error?.code.startsWith("source_")
                    ? 400
                    : 502,
                { message: error?.message ?? "ElevenLabs dubbing failed." },
            );
        }
        if (language.status !== "completed") continue;
        // ElevenLabs charges exactly the seconds it reports.
        const reported = project.media?.duration_s;
        if (reported && reported > audio.seconds + 0.1)
            log.error(
                "ElevenLabs charged {reported} s for audio measured as {measured} s",
                { reported, measured: audio.seconds, projectId },
            );
        seconds = reported || audio.seconds;
    }

    // Its signed link lasts an hour, so each download asks for a new one.
    const download = async () => {
        const url = (await readDub())[1].outputs?.lossless_audio;
        const response = url
            ? await fetchUpstream(url, {
                  signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
                  errorLabel: "Failed to download the ElevenLabs dub",
              })
            : undefined;
        const length = Number(response?.headers.get("content-length"));
        if (!response?.body || !length) {
            throw UpstreamError.fromProvider(502, {
                message: "ElevenLabs returned no dubbed audio.",
            });
        }
        return { stream: response.body, length };
    };
    return {
        ...(await download().catch(download)),
        reopen: download,
        seconds,
    };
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

async function createProject(
    headers: Record<string, string>,
    audio: CleanAudio,
    targetLanguage: string,
    reference: string,
): Promise<Project> {
    const { body, contentType } = streamForm([
        ["model_id", "dubbing_v2.5"],
        ["target_language", targetLanguage],
        ["reference", reference],
        ["file", audio],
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

async function findProject(
    headers: Record<string, string>,
    reference: string,
): Promise<Project | undefined> {
    const read = async (url: string) =>
        (
            await fetchUpstream(url, {
                headers,
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            })
        ).json();
    // Newest first. Only a single project lists its languages.
    const { projects } = (await read(`${ENDPOINT}?page_size=100`)) as {
        projects: Project[];
    };
    const found = projects.find((project) => project.reference === reference);
    return (
        found && ((await read(`${ENDPOINT}/${found.project_id}`)) as Project)
    );
}

async function renewHold(c: Context<Env>): Promise<void> {
    const userId = c.var.auth?.user?.id;
    const hold = c.var.walletHold;
    if (userId && hold)
        await renewWalletHold(drizzle(c.env.DB), userId, hold.id);
}
