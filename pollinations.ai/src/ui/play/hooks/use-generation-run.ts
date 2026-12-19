import type {
    DecisionAnswer,
    DecisionQuestion,
    ModelCategory,
    ModelInfo,
    Pollinations,
} from "@pollinations/sdk";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type imageOutput, imageResult } from "../image-output";
import { type model3dResolution, model3dResult } from "../playground-3d";
import {
    generatePlaygroundAudio,
    type ReferenceUploads,
    uploadReference,
} from "../playground-audio";
import type { ModelRunStat } from "../run-stats";
import type { createRunStore } from "../run-store";
import {
    REFERENCE_MEDIA_ORDER,
    type ReferenceMedia,
} from "./use-reference-uploads";

export type GenerationResult =
    | ReturnType<typeof imageResult>
    | ReturnType<typeof model3dResult>
    | {
          type: "video" | "audio" | "stems";
          url: string;
          filename: string;
      }
    | {
          type: "text";
          text: string;
      }
    | { type: "decision"; answer: DecisionAnswer; question: string };

const RECONNECT_ATTEMPTS = 3;

// A dropped connection rejects fetch with a TypeError: "Failed to fetch" in
// Chrome, "Load failed" in Safari, "NetworkError…" in Firefox. Gen's own
// 4xx/5xx answers arrive as PollinationsError and are never resent.
export const connectionDropped = (error: unknown) =>
    error instanceof TypeError &&
    /failed to fetch|load failed|network ?error/i.test(error.message);

// A phone that locks its screen suspends the page and drops the request, so
// reconnect once the visitor is back rather than while the network is down.
const pageVisible = () =>
    new Promise<void>((resolve) => {
        const check = () => {
            if (document.visibilityState !== "visible") return;
            document.removeEventListener("visibilitychange", check);
            resolve();
        };
        document.addEventListener("visibilitychange", check);
        check();
    });

export function runErrorMessage(error: unknown, canReuseSeed: boolean): string {
    if (connectionDropped(error))
        return canReuseSeed
            ? "The connection dropped. Generate again without changing the model, prompt, or settings to reuse the same seed."
            : "The connection dropped before Play received a result. Check your connection before trying again.";
    if (error instanceof Error) return error.message;
    return "Something went wrong. Please try again.";
}

/** MIME subtypes that are not the usual file extension. */
const FILE_EXTENSIONS: Record<string, string> = {
    "audio/mpeg": "mp3",
    "audio/x-wav": "wav",
    "video/quicktime": "mov",
};

export function mediaResult(
    type: "video" | "audio",
    { buffer, contentType }: { buffer: ArrayBuffer; contentType: string },
): { type: "video" | "audio"; url: string; filename: string } {
    const mime = contentType.split(";")[0].trim();
    return {
        type,
        url: URL.createObjectURL(new Blob([buffer], { type: contentType })),
        filename: `pollinations-playground.${FILE_EXTENSIONS[mime] ?? mime.split("/")[1]}`,
    };
}

export type GenerationSession = {
    client: Pollinations;
    referenceUrls: ReferenceUploads;
};

/** The model fields a generation request reads. */
export type GenerationModel = {
    id: string;
    category: ModelCategory;
    inputModalities: string[];
    supportedEndpoints: string[];
    transcriptionOptions?: ModelInfo["transcription_options"];
};

/** Everything one Generate press sends, gathered by the component. */
export type GenerationRequest = {
    /** The tab whose run this is, shown while it is in flight. */
    category: string;
    prompt: string;
    session: GenerationSession | null;
    model: GenerationModel | undefined;
    /** Why the button cannot fire, or null when it can. */
    blockedReason: string | null;
    decisionRequest?: {
        model: string;
        state: string;
        questions: {
            decision: DecisionQuestion & { instructions: string };
        };
    };
    acceptsImageParam: boolean;
    referenceImages: File[];
    videoReferenceMedia: ReferenceMedia[];
    videoReferences: Record<ReferenceMedia, File[]>;
    /** Set only when the video model lets the visitor choose sound. */
    videoSound?: boolean;
    videoDuration?: number;
    videoAspectRatio?: string;
    resolution?: string;
    seed: number;
    imageSize: { width?: number; height?: number };
    outputOptions: ReturnType<typeof imageOutput>["request"];
    format: Parameters<typeof imageResult>[1];
    formatMode?: string;
    resolution3d: ReturnType<typeof model3dResolution>;
    audioFiles: File[];
    voice?: string;
    audioDuration?: number;
    language: string;
    stemVariationId: Parameters<
        typeof generatePlaygroundAudio
    >[2]["stemVariationId"];
    /** A visual success rotates that media type's automatic seed. */
    onVisualSuccess: (category: "image" | "video") => void;
    onModel3dSuccess: () => void;
};

export type UseGenerationRunOptions = {
    runStore: ReturnType<typeof createRunStore<GenerationResult>>;
    /** Where the per-model run stats (average cost and time) come from. */
    statsUrl: string;
    /**
     * The request as it stands now. Read when Generate is pressed, so the
     * hook can be called before the component has derived every field.
     */
    getRequest: () => GenerationRequest;
};

/**
 * One tab's generation run: its result, progress and error from the run
 * store, the catalog's run stats, and Generate itself. A dropped connection
 * reconnects: resending the identical request joins the generation still
 * running or returns its cached file, so a reconnect is billed once.
 */
export function useGenerationRun({
    runStore,
    statsUrl,
    getRequest,
}: UseGenerationRunOptions) {
    const { result, running, error, notice } = useSyncExternalStore(
        runStore.subscribe,
        runStore.get,
    );
    const isGenerating = running !== null;
    const [stats, setStats] = useState<ModelRunStat[]>();
    const responseRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        fetch(statsUrl, {
            signal: AbortSignal.timeout(5000),
        })
            .then((response) => response.json())
            .then(({ data }) => setStats(data ?? []))
            .catch(() => setStats([]));
    }, [statsUrl]);

    // A new run brings its response area into view.
    useEffect(() => {
        if (isGenerating)
            responseRef.current?.scrollIntoView({ block: "nearest" });
    }, [isGenerating]);

    async function generate() {
        const request = getRequest();
        const { session, model: currentModel, blockedReason } = request;
        const trimmedPrompt = request.prompt;
        const is3d = currentModel?.category === "3d";

        if (isGenerating || !session || !currentModel || blockedReason) return;

        runStore.start(request.category);
        const reconnecting = async <T>(send: () => Promise<T>) => {
            for (let attempt = 1; ; attempt++) {
                try {
                    return await send();
                } catch (err) {
                    if (
                        !connectionDropped(err) ||
                        attempt === RECONNECT_ATTEMPTS
                    )
                        throw err;
                    runStore.set({
                        notice: `Connection dropped, reconnecting to your ${is3d ? "3D model" : currentModel.category} (attempt ${attempt + 1} of ${RECONNECT_ATTEMPTS})…`,
                    });
                    await new Promise((resolve) =>
                        setTimeout(resolve, attempt * 2000),
                    );
                    await pageVisible();
                }
            }
        };

        let canReuseSeed = false;
        try {
            const { client } = session;
            const { decisionRequest } = request;
            if (decisionRequest) {
                const { answers } = await client.decision(decisionRequest);
                const answer = answers.decision;
                if (answer?.type !== decisionRequest.questions.decision.type)
                    throw new Error("The model returned an unexpected answer.");
                runStore.set({
                    result: {
                        type: "decision",
                        answer,
                        question:
                            decisionRequest.questions.decision.instructions,
                    },
                });
                return;
            }
            const uploadFiles = (files: File[]) =>
                reconnecting(() =>
                    Promise.all(
                        files.map((file) =>
                            uploadReference(
                                client,
                                file,
                                session.referenceUrls,
                            ),
                        ),
                    ),
                );
            const referenceUrls = request.acceptsImageParam
                ? await uploadFiles(request.referenceImages)
                : [];

            if (currentModel.category === "3d") {
                canReuseSeed = true;
                const response = await reconnecting(() =>
                    client.model3d(trimmedPrompt, {
                        model: currentModel.id,
                        referenceImage: referenceUrls.length
                            ? referenceUrls
                            : undefined,
                        resolution: request.resolution3d,
                        seed: request.seed,
                    }),
                );
                runStore.set({ result: model3dResult(response) });
                request.onModel3dSuccess();
                return;
            }

            if (currentModel.category === "video") {
                const [images, videos, audios] = await Promise.all(
                    REFERENCE_MEDIA_ORDER.map((media) =>
                        request.videoReferenceMedia.includes(media)
                            ? uploadFiles(request.videoReferences[media])
                            : Promise.resolve([]),
                    ),
                );
                canReuseSeed = true;
                const response = await reconnecting(() =>
                    client.video(trimmedPrompt, {
                        audio: request.videoSound,
                        referenceImages: images.length ? images : undefined,
                        referenceVideos: videos.length ? videos : undefined,
                        referenceAudios: audios.length ? audios : undefined,

                        model: currentModel.id,
                        duration: request.videoDuration,
                        aspectRatio: request.videoAspectRatio || undefined,
                        resolution: request.resolution,
                        seed: request.seed,
                        referenceImage:
                            referenceUrls.length > 0
                                ? referenceUrls
                                : undefined,
                    }),
                );
                runStore.set({ result: mediaResult("video", response) });
                request.onVisualSuccess("video");
                return;
            }

            if (currentModel.category === "image") {
                canReuseSeed = true;
                const response = await reconnecting(() =>
                    client.image(trimmedPrompt, {
                        model: currentModel.id,
                        ...request.imageSize,
                        ...request.outputOptions,
                        resolution: request.resolution,
                        seed: request.seed,
                        referenceImage:
                            referenceUrls.length > 0
                                ? referenceUrls
                                : undefined,
                    }),
                );
                runStore.set({
                    result: imageResult(
                        response,
                        request.formatMode === "default"
                            ? undefined
                            : request.format,
                    ),
                });
                request.onVisualSuccess("image");
                return;
            }

            if (currentModel.category === "audio") {
                const response = await generatePlaygroundAudio(
                    client,
                    currentModel,
                    {
                        prompt: trimmedPrompt,
                        file: request.audioFiles[0],
                        referenceUrls: session.referenceUrls,
                        voice: request.voice,
                        duration: request.audioDuration,
                        language: request.language,
                        stemVariationId: request.stemVariationId,
                    },
                );
                runStore.set({
                    result:
                        response.type === "text"
                            ? response
                            : response.type === "stems"
                              ? {
                                    type: "stems",
                                    url: URL.createObjectURL(response.archive),
                                    filename: "stems.zip",
                                }
                              : mediaResult("audio", response),
                });
                return;
            }
        } catch (err) {
            runStore.set({ error: runErrorMessage(err, canReuseSeed) });
        } finally {
            runStore.set({ running: null, notice: null });
        }
    }

    return {
        result,
        running,
        error,
        notice,
        isGenerating,
        stats,
        responseRef,
        generate,
    };
}
