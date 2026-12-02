import { z } from "zod";
import { requireApiKey } from "../utils/authUtils.js";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    fetchResponseWithAuth,
    readMediaLink,
} from "../utils/coreUtils.js";

const DEFAULT_POLL_MS = 5000;

/** The status endpoint sends Retry-After while a job is still pending. */
function pollDelayMs(response) {
    const seconds = Number(response.headers.get("Retry-After"));
    return Number.isFinite(seconds) && seconds > 0
        ? seconds * 1000
        : DEFAULT_POLL_MS;
}

function pause(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getMediaJob(params, context) {
    requireApiKey(context);

    let response = await fetchResponseWithAuth(
        buildUrl(`/v1/jobs/${params.id}`),
        {},
        context,
    );
    let job = await response.json();
    while (params.wait && job.status === "pending") {
        await pause(pollDelayMs(response));
        response = await fetchResponseWithAuth(
            buildUrl(`/v1/jobs/${params.id}`),
            {},
            context,
        );
        job = await response.json();
    }

    if (job.status !== "succeeded") {
        return createMCPResponse([createTextContent(job, true)]);
    }

    // Only a finished job has a stored file; the enclosure link is its public URL.
    const { contentType, mediaUrl } = await readMediaLink(
        await fetchResponseWithAuth(
            buildUrl(`/v1/jobs/${params.id}/result`),
            {},
            context,
        ),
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
        "getMediaJob",
        "Read the status of an async media job returned by respond_async. A finished job also returns its stored media.pollinations.ai resource link.",
        {
            id: z
                .string()
                .min(1)
                .describe(
                    "Job id returned by a generation called with respond_async",
                ),
            wait: z
                .boolean()
                .optional()
                .describe(
                    "Poll until the job leaves pending instead of reading the status once",
                ),
        },
        getMediaJob,
    ],
];
