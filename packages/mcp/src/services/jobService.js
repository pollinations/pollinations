import { z } from "zod";
import { requireApiKey } from "../utils/authUtils.js";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    fetchJsonWithAuth,
    fetchMediaLink,
} from "../utils/coreUtils.js";

async function getGenerationJob(params, context) {
    requireApiKey(context);

    const job = await fetchJsonWithAuth(
        buildUrl(`/v1/jobs/${encodeURIComponent(params.id)}`),
        {},
        context,
    );
    if (job.status !== "succeeded") {
        return createMCPResponse([createTextContent(job, true)]);
    }

    // result_url needs the caller's key; its enclosure link is the public media URL.
    const { contentType, mediaUrl } = await fetchMediaLink(
        job.result_url,
        {},
        context,
    );
    return createMCPResponse([
        {
            type: "resource_link",
            uri: mediaUrl,
            name: "Generated media",
            mimeType: contentType,
        },
        createTextContent(job, true),
    ]);
}

export const jobTools = [
    [
        "getGenerationJob",
        "Check a media generation that was started with async=true on generateImage, generateVideo, generateAudio or generate3D. Pass the job id from that response. Returns status pending, succeeded or failed; poll again after about 5 seconds while pending. When succeeded, the media is returned as an unlisted media.pollinations.ai resource link.",
        {
            id: z
                .string()
                .regex(
                    /^[0-9a-f]{64}$/,
                    "Job id must be the 64-character hex id returned by an async generation",
                )
                .describe("Async media job id"),
        },
        getGenerationJob,
    ],
];
