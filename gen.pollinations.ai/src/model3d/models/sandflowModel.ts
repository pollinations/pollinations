import { Buffer } from "node:buffer";
import { UpstreamError } from "@shared/error.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { sleep } from "@/image/util.ts";
import { fetchUserImage } from "@/userImage.ts";
import { assertGlb, chargedError, requirePrompt } from "../modelUtils.ts";
import type { Model3dParams } from "../params.ts";
import { createSandflowLimits } from "../sandflowLimits.ts";

const base = "https://app.sandflow.ai/api/v1";
const invalid = () =>
    UpstreamError.fromProvider(502, {
        message: "Invalid Sandflow generation response.",
    });

export function sandflowInput(prompt: string, params: Model3dParams) {
    const model = params.model.slice("sandflow/".length).split(":")[0];
    const agent = model === "sand3d-object-v1";
    const paid = agent || params.model.endsWith(":paid");
    const count = params.image.length;
    if (!paid && params.effort)
        throw new UpstreamError(400, {
            message: "Effort is available only on paid Sandflow models.",
        });
    if (count > (paid ? 4 : 1))
        throw new UpstreamError(400, {
            message: `This model accepts up to ${paid ? 4 : 1} reference image(s).`,
        });
    if (!count || (paid && !agent)) requirePrompt(prompt, params.model);
    const text = count && !paid ? undefined : prompt.trim() || undefined;
    if (text && text.length > 8000)
        throw new UpstreamError(400, {
            message: "Sandflow prompts can contain up to 8000 characters.",
        });
    const effort = paid
        ? (params.effort ?? (agent ? "high" : "low"))
        : model === "dust-v1-9b"
          ? undefined
          : "dust";
    return {
        paid,
        agent,
        body: { model, effort, prompt: text, output_format: "glb" },
    };
}

export function sandflowBilling(micros: unknown, paid: boolean) {
    if (
        typeof micros !== "number" ||
        !Number.isSafeInteger(micros) ||
        micros < 0 ||
        (!paid && micros > 0)
    )
        throw invalid();
    return { units: micros / 1e6, unitCost: 1 };
}

type SandflowFailure = { error?: { code?: string } | null };

export function sandflowFailure(
    failure: SandflowFailure | null,
    message: string,
) {
    if (failure?.error?.code === "input_refused")
        return new UpstreamError(422, {
            errorCode: "content_policy_violation",
            message:
                "Sandflow declined this input. Try a different prompt or reference image.",
        });
    return UpstreamError.fromProvider(502, { message });
}

type Job = SandflowFailure & {
    id: string;
    status: string;
    files?: { name: string; url: string }[];
    cost?: { charged?: { usd_micro: number } };
};
type Upload = {
    id: string;
    upload: { url: string; method: string; headers: Record<string, string> };
};

export function sandflowRetryDelay(
    status: number | undefined,
    attempt: number,
    operation: "read" | "submit" | "upload",
) {
    if (operation === "upload" || (operation === "submit" && attempt >= 2))
        return;
    if (
        status !== undefined &&
        status < 500 &&
        !(operation === "read" && status === 429)
    )
        return;
    return Math.min(30000, 2000 * 2 ** attempt);
}

export async function callSandflow(
    c: Context<Env>,
    prompt: string,
    params: Model3dParams,
) {
    const { paid, agent, body } = sandflowInput(prompt, params);
    const user = c.var.auth?.user?.id;
    if (!user)
        throw new UpstreamError(401, { message: "Authentication required." });
    const key = c.env.SANDFLOW_API_KEY;
    if (!key)
        throw new UpstreamError(503, { message: "Sandflow is unavailable." });
    const limits = createSandflowLimits(c.env, user, params.model, (seconds) =>
        c.header("Retry-After", String(seconds)),
    );
    let pending = false;
    async function request<T>(
        url: string,
        init: RequestInit,
        read: (response: Response) => Promise<T>,
    ) {
        if (!url?.startsWith("https://")) throw invalid();
        const operation =
            !init.method || init.method === "GET"
                ? "read"
                : url === `${base}/generations`
                  ? "submit"
                  : "upload";
        for (let attempt = 0; ; attempt++) {
            const remaining = limits.deadline - Date.now();
            if (remaining <= 0)
                throw new UpstreamError(504, {
                    message: "Sandflow job reservation expired.",
                });
            const response = await fetch(url, {
                ...init,
                redirect: "manual",
                signal: AbortSignal.timeout(Math.min(60000, remaining)),
            }).catch(() => undefined);
            // A later rejection cannot rule out a job whose first response was lost.
            if (operation === "submit" && (!response || response.ok))
                pending = true;
            if (response?.ok) {
                try {
                    return await read(response);
                } catch {
                    // A broken stream can interrupt a successful response.
                }
            } else if (response?.status === 429) await limits.backoff(response);
            if (response?.status === 400 && url.startsWith(`${base}/`))
                throw sandflowFailure(
                    await response.json<SandflowFailure>().catch(() => null),
                    "Sandflow request failed.",
                );
            const status = response?.ok ? undefined : response?.status;
            const delay = sandflowRetryDelay(status, attempt, operation);
            if (delay === undefined || Date.now() + delay >= limits.deadline)
                throw UpstreamError.fromProvider(status === 429 ? 429 : 502, {
                    message: "Sandflow request failed.",
                });
            await sleep(delay);
            await limits.request();
        }
    }
    function api<T>(path: string, method: string, data?: unknown) {
        // Build once so a lost response never causes a second billable generation.
        return request(
            base + path,
            {
                method,
                headers: {
                    Accept: "application/json",
                    "User-Agent": "Pollinations/1.0 (+https://pollinations.ai)",
                    Authorization: `Bearer ${key}`,
                    "Content-Type": "application/json",
                    ...(method === "POST"
                        ? { "Idempotency-Key": crypto.randomUUID() }
                        : {}),
                },
                body: JSON.stringify(data),
            },
            (response) => response.json<T>(),
        );
    }
    await limits.start(params.image.length ? "upload" : "start", paid);
    try {
        const images: string[] = [];
        for (const url of params.image) {
            const { bytes, mimeType } = await fetchUserImage(url, {
                maxBytes: 8_000_000,
            });
            if (!["image/png", "image/jpeg", "image/webp"].includes(mimeType))
                throw new UpstreamError(400, {
                    message: "Use a PNG, JPEG or WebP reference image.",
                });
            if (images.length) await limits.request();
            const { id, upload } = await api<Upload>("/files", "POST", {
                purpose: "reference",
                filename: `reference.${mimeType.split("/")[1]}`,
                content_type: mimeType,
                bytes: bytes.byteLength,
            });
            if (!id || upload?.method !== "PUT") throw invalid();
            await limits.request();
            await request(
                upload.url,
                {
                    method: "PUT",
                    headers: upload.headers,
                    body: bytes.slice().buffer,
                },
                async () => {},
            );
            await limits.request();
            const file = await api<{ status: string }>(
                `/files/${encodeURIComponent(id)}/complete`,
                "POST",
            );
            if (file.status !== "ready") throw invalid();
            images.push(id);
        }
        if (images.length) await limits.request("submit");
        let job = await api<Job>("/generations", "POST", {
            ...body,
            ...(images.length ? { images } : {}),
        });
        while (job.status === "queued" || job.status === "running") {
            if (!job.id) throw invalid();
            await sleep(agent ? 20000 : 8000);
            await limits.request();
            job = await api<Job>(
                `/generations/${encodeURIComponent(job.id)}`,
                "GET",
            );
        }
        pending = false;
        if (job.status !== "succeeded")
            throw sandflowFailure(job, "Sandflow generation failed.");
        const providerBilling = sandflowBilling(
            job.cost?.charged?.usd_micro,
            paid,
        );
        let buffer: Buffer;
        try {
            const mesh = job.files?.find((file) => file.name === "model.glb");
            if (!mesh) throw invalid();
            await limits.request();
            buffer = Buffer.from(
                await request(mesh.url, {}, (response) =>
                    response.arrayBuffer(),
                ),
            );
            assertGlb(buffer);
        } catch (error) {
            throw chargedError(error, providerBilling);
        }
        return {
            buffer,
            contentType: "model/gltf-binary",
            trackingData: {
                usage: { completionImageTokens: 1 },
                providerBilling,
            },
        };
    } finally {
        // Keep the reservation until expiry if the upstream job may still be running.
        // Releasing the slot early is best-effort: it must not replace the
        // result or a charged error; the reservation expires on its own.
        if (!pending) await limits.finish().catch(() => undefined);
    }
}
