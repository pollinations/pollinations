import { HTTPException } from "hono/http-exception";

export class GenerationPausedError extends HTTPException {
    constructor(cause?: unknown) {
        super(503, {
            message: "Pollinations is temporarily unavailable.",
            cause,
        });
    }
}

// Store only completed reads. A pending R2 operation belongs to its request.
const observations = new WeakMap<
    R2Bucket,
    { started: number; paused: boolean }
>();
const INGRESS_CACHE_MS = 1_000;

export async function assertGenerationRunning(
    env: { GENERATION_CONTROL: R2Bucket },
    beforeDispatch = false,
): Promise<void> {
    const bucket = env.GENERATION_CONTROL;
    const started = Date.now();
    const previous = observations.get(bucket);
    if (
        !beforeDispatch &&
        previous &&
        started - previous.started < INGRESS_CACHE_MS
    ) {
        if (previous.paused) throw new GenerationPausedError();
        return;
    }

    let paused: boolean;
    try {
        paused = (await bucket.head("generation-paused")) !== null;
    } catch (cause) {
        // If the control is unavailable, starting more paid work is unsafe.
        throw new GenerationPausedError(cause);
    }
    const latest = observations.get(bucket);
    if (!latest || latest.started <= started) {
        observations.set(bucket, { started, paused });
    }
    if (paused) throw new GenerationPausedError();
}
