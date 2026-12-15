import { Buffer } from "node:buffer";
import { UpstreamError } from "@shared/error.ts";
import type { Context } from "hono";
import type { Env } from "@/env.ts";
import { sleep } from "@/image/util.ts";
import { fetchUserImage } from "@/userImage.ts";
import { assertGlb, requirePrompt } from "../modelUtils.ts";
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
        micros > 0 !== paid
    )
        throw invalid();
    return { units: micros / 1e6, unitCost: 1 };
}

type Job = {
    id: string;
    status: string;
    files?: { name: string; url: string }[];
    cost?: { charged?: { usd_micro: number } };
};
type Upload = {
    id: string;
    upload: { url: string; method: string; headers: Record<string, string> };
};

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
    const limits = createSandflowLimits(c.env, user, (seconds) =>
        c.header("Retry-After", String(seconds)),
    );
    async function request(url: string, init: RequestInit = {}) {
        if (!url?.startsWith("https://")) throw invalid();
        const response = await fetch(url, {
            ...init,
            redirect: "manual",
        }).catch(() => {
            throw invalid();
        });
        if (response.status === 429) await limits.backoff(response);
        if (!response.ok)
            throw UpstreamError.fromProvider(
                response.status === 429 ? 429 : 502,
                { message: "Sandflow request failed." },
            );
        return response;
    }
    async function api<T>(path: string, method: string, data?: unknown) {
        const response = await request(base + path, {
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
        });
        return response.json<T>();
    }
    await limits.start(params.image.length ? "upload" : "start");
    let pending = false;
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
            await request(upload.url, {
                method: "PUT",
                headers: upload.headers,
                body: bytes.slice().buffer,
            });
            await limits.request();
            const file = await api<{ status: string }>(
                `/files/${encodeURIComponent(id)}/complete`,
                "POST",
            );
            if (file.status !== "ready") throw invalid();
            images.push(id);
        }
        if (images.length) await limits.request("submit");
        pending = true;
        let job = await api<Job>("/generations", "POST", {
            ...body,
            ...(images.length ? { images } : {}),
        });
        if (!job.id) throw invalid();
        const path = `/generations/${encodeURIComponent(job.id)}`;
        while (job.status === "queued" || job.status === "running") {
            await sleep(agent ? 20000 : 8000);
            await limits.request();
            try {
                job = await api<Job>(path, "GET");
            } catch (error) {
                if (error instanceof UpstreamError && error.status === 429)
                    continue;
                throw error;
            }
        }
        pending = false;
        if (job.status !== "succeeded")
            throw UpstreamError.fromProvider(502, {
                message: "Sandflow generation failed.",
            });
        const providerBilling = sandflowBilling(
            job.cost?.charged?.usd_micro,
            paid,
        );
        const mesh = job.files?.find((file) => file.name === "model.glb");
        if (!mesh) throw invalid();
        await limits.request();
        const buffer = Buffer.from(
            await (await request(mesh.url)).arrayBuffer(),
        );
        assertGlb(buffer);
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
        if (!pending) await limits.finish();
    }
}
