import { UpstreamError } from "@shared/error.ts";
import type { ImageGenerationResult } from "../createAndReturnImages.ts";
import { getImageEnv } from "../env.ts";
import type { ImageParams } from "../params.ts";
import { sleep } from "../util.ts";
import { closestRatioLogSpace } from "../utils/aspectRatio.ts";
import { fetchUpstream } from "../utils/fetchUpstream.ts";
import { downloadUserImage } from "../utils/imageDownload.ts";
import { FLUX3_ASPECT_RATIOS } from "./openRouterImageModel.ts";

type BflResult = {
    status: string;
    result?: { sample?: string };
    cost?: number;
};

export async function callBflFlux31(
    prompt: string,
    params: ImageParams,
): Promise<ImageGenerationResult> {
    const key = getImageEnv("BFL_API_KEY");
    if (!key) {
        throw UpstreamError.fromProvider(503, {
            message: "Black Forest Labs is unavailable",
        });
    }

    const images = await Promise.all(
        params.image.map(async (url) => {
            const { buffer, mimeType } = await downloadUserImage(url);
            return `data:${mimeType};base64,${Buffer.from(buffer).toString("base64")}`;
        }),
    );
    const aspectRatio =
        params.aspectRatio === "adaptive"
            ? "auto"
            : (params.aspectRatio ??
              closestRatioLogSpace(
                  params.width,
                  params.height,
                  FLUX3_ASPECT_RATIOS,
              ));
    const headers = { "x-key": key, "Content-Type": "application/json" };
    const submission = await fetchUpstream(
        "https://api.bfl.ai/v1/flux-3.1-image",
        {
            method: "POST",
            headers,
            redirect: "manual",
            body: JSON.stringify({
                prompt,
                mode: "fast",
                resolution: params.resolution ?? "1k",
                aspect_ratio: aspectRatio,
                ...(images.length > 0 ? { images } : {}),
            }),
        },
    );
    const submitted = await submission.json<{
        polling_url?: string;
        cost?: number;
    }>();
    const pollingUrl = URL.parse(submitted.polling_url ?? "");
    if (
        pollingUrl?.protocol !== "https:" ||
        !/^api(?:\.[a-z0-9-]+)*\.bfl\.ai$/.test(pollingUrl.hostname) ||
        pollingUrl.pathname !== "/v1/get_result"
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "Black Forest Labs returned an invalid polling URL",
        });
    }

    let result: BflResult;
    do {
        await sleep(1000);
        result = await (
            await fetchUpstream(pollingUrl.href, {
                headers,
                redirect: "manual",
            })
        ).json<BflResult>();
    } while (
        ["Pending", "Reasoning", "Generating", "Processing"].includes(
            result.status,
        )
    );

    if (result.status !== "Ready" || !result.result?.sample) {
        const moderated = /moderat/i.test(result.status);
        throw UpstreamError.fromProvider(moderated ? 400 : 502, {
            message: moderated
                ? "Black Forest Labs rejected the request for content policy"
                : "Black Forest Labs did not return an image",
        });
    }

    // Some BFL regions return the cost only on submission. The successful
    // request's submitted cost matched the BFL usage ledger in live tests.
    const credits = result.cost ?? submitted.cost;
    if (
        typeof credits !== "number" ||
        !Number.isFinite(credits) ||
        credits <= 0
    ) {
        throw UpstreamError.fromProvider(502, {
            message: "Black Forest Labs returned no valid image charge",
        });
    }

    const image = await fetchUpstream(result.result.sample);
    return {
        buffer: Buffer.from(await image.arrayBuffer()),
        mimeType: image.headers.get("content-type") ?? undefined,
        trackingData: {
            actualModel: "flux-3.1-image-fast",
            providerBilling: { units: credits, unitCost: 0.01 },
            usage: { completionImageTokens: 1 },
        },
    };
}
