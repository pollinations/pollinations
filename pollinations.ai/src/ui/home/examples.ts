import type { ModelInfo } from "@pollinations/sdk";
import { formatPollen } from "@pollinations/ui/wallet";
import { API_BASE_URL } from "../../config";

export const featuredVideo = {
    promoted: true,
    title: "Wan 2.2",
    model: "alibaba/wan-2.2-fast",
    prompt: "A tiny pixel-art bee flies through a greenhouse full of sunflowers at sunset.",
    duration: 5,
};

export type HomePrice = {
    id: string;
    title: string;
    category: "image" | "video";
    cost: string;
    eligibility: string;
};

// These two image models charge one image unit per result. The video example
// uses the text-to-video rate, not the separate video-edit rate.
export function homePrices(catalog: ModelInfo[]): HomePrice[] {
    const prices: HomePrice[] = [];
    for (const id of [
        "black-forest-labs/flux.1-schnell",
        "meta/muse-image-2",
        featuredVideo.model,
    ]) {
        const model = catalog.find((entry) => entry.name === id);
        if (!model?.pricing) continue;
        const isVideo = id === featuredVideo.model;
        const unit = isVideo
            ? model.pricing.completionVideoSeconds
            : model.pricing.completionImageTokens;
        if (unit == null || String(unit).trim() === "") continue;
        const price = Number(unit) * (isVideo ? featuredVideo.duration : 1);
        if (!Number.isFinite(price) || price < 0) continue;
        prices.push({
            id,
            title: model.title ?? id,
            category: isVideo ? "video" : "image",
            cost: `$${formatPollen(price)}`,
            eligibility: model.paid_only ? "Paid only" : "Quest or paid",
        });
    }
    return prices;
}

const { prompt, model, duration } = featuredVideo;
export const videoSearch = {
    task: "video",
    prompt,
    model,
    duration: String(duration),
};
const endpoint = `${API_BASE_URL}/video/${encodeURIComponent(prompt)}?model=${model}&duration=${duration}`;

export const examples = {
    CLI: `polli gen video "${prompt}" --model ${model} --duration ${duration} --output bee.mp4`,
    cURL: [
        "curl --fail",
        '  -H "Authorization: Bearer $POLLINATIONS_API_KEY"',
        "  -o bee.mp4",
        `  '${endpoint}'`,
    ].join(" \\\n"),
    JavaScript: `import { writeFile } from "node:fs/promises";

const response = await fetch("${endpoint}", {
  headers: { Authorization: "Bearer " + process.env.POLLINATIONS_API_KEY }
});
if (!response.ok) throw new Error(response.statusText);
await writeFile("bee.mp4", new Uint8Array(await response.arrayBuffer()));`,
    Python: `import os, requests

response = requests.get("${endpoint}", headers={
    "Authorization": "Bearer " + os.environ["POLLINATIONS_API_KEY"]
})
response.raise_for_status()
with open("bee.mp4", "wb") as file:
    file.write(response.content)`,
};
