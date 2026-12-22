import { z } from "zod";
import { requireApiKey } from "../utils/authUtils.js";
import {
    buildUrl,
    createMCPResponse,
    createTextContent,
    readMediaLink,
    requestMedia,
} from "../utils/coreUtils.js";
import { validateImageModel, validateVideoModel } from "../utils/models.js";

async function generateImage(params, context) {
    requireApiKey(context);

    if (params.model) {
        const validation = await validateImageModel(params.model, context);
        if (!validation.valid) {
            throw new Error(
                `${validation.error} Did you mean: ${validation.suggestions.join(", ")}? ` +
                    "Use listModels with type=image to see all available models.",
            );
        }
    }

    const body = {
        prompt: params.prompt,
        model: params.model,
        n: params.n,
        size: params.size,
        resolution: params.resolution,
        quality: params.quality,
        response_format: "url",
        user: params.user,
        image: params.image,
        safe: params.safe,
        seed: params.seed,
        transparent: params.transparent,
        guidance_scale: params.guidance_scale,
    };
    const { job, response } = await requestMedia(
        buildUrl("/v1/images/generations"),
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        },
        context,
        params.async,
    );
    if (job) return createMCPResponse([createTextContent(job, true)]);
    const result = await response.json();
    const image = result.data?.[0];
    if (!image?.url) throw new Error("Image API returned no image URL");

    return createMCPResponse([
        {
            type: "resource_link",
            uri: image.url,
            name: "Generated image",
            mimeType: image.media_type,
        },
        createTextContent(result, true),
    ]);
}

async function prepareVideoRequest(params, context) {
    const {
        prompt,
        model = "veo",
        duration,
        aspectRatio,
        resolution,
        width,
        height,
        audio,
        image,
        reference_images,
        reference_videos,
        reference_audios,
        task_type,
        quality,
        seed,
        safe,
    } = params;

    const validation = await validateVideoModel(model, context);
    if (!validation.valid) {
        throw new Error(
            `${validation.error} Did you mean: ${validation.suggestions.join(", ")}? ` +
                "Use listModels with type=video to see all available models.",
        );
    }

    return {
        encodedPrompt: encodeURIComponent(prompt),
        queryParams: {
            model,
            duration,
            aspectRatio,
            resolution,
            width,
            height,
            audio,
            image,
            reference_images,
            reference_videos,
            reference_audios,
            task_type,
            quality,
            seed,
            safe,
        },
    };
}

async function generateVideo(params, context) {
    requireApiKey(context);

    const { encodedPrompt, queryParams } = await prepareVideoRequest(
        params,
        context,
    );
    const url = buildUrl(`/video/${encodedPrompt}`, queryParams);
    const { job, response } = await requestMedia(
        url,
        {},
        context,
        params.async,
    );
    if (job) return createMCPResponse([createTextContent(job, true)]);
    const { contentType, mediaUrl } = await readMediaLink(response);
    return createMCPResponse([
        {
            type: "resource_link",
            uri: mediaUrl,
            name: "Generated video",
            mimeType: contentType,
        },
        createTextContent(
            {
                prompt: params.prompt,
                ...queryParams,
                url: mediaUrl,
            },
            true,
        ),
    ]);
}

const resolutionSchema = z
    .enum(["1k", "2k", "360p", "480p", "720p", "768p", "1080p", "4k"])
    .optional()
    .describe(
        "Output resolution, one of the model's resolutions in listModels. The first is the default; higher ones can cost more",
    );

const imageParamsSchema = {
    prompt: z.string().min(1).max(32000).describe("Image prompt"),
    model: z
        .string()
        .optional()
        .describe(
            "Canonical image model name or alias returned by listModels with type=image",
        ),
    n: z
        .literal(1)
        .optional()
        .describe("Number of images (the API currently supports 1)"),
    size: z
        .string()
        .optional()
        .describe("Image size as WIDTHxHEIGHT, for example 1024x1024"),
    resolution: resolutionSchema,
    quality: z
        .enum(["standard", "hd", "low", "medium", "high", "auto"])
        .optional()
        .describe("Image quality"),
    user: z.string().optional().describe("End-user identifier"),
    image: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe("HTTP(S) image URL or URLs to edit or use as references"),
    safe: z
        .union([z.string(), z.boolean()])
        .optional()
        .describe("Pollinations safety options"),
    seed: z.number().int().optional().describe("Random seed"),
    transparent: z
        .boolean()
        .optional()
        .describe("Request a transparent background where supported"),
    guidance_scale: z
        .number()
        .optional()
        .describe("Guidance scale where supported"),
    async: z
        .boolean()
        .optional()
        .describe(
            "Return a job id immediately instead of waiting for the image; poll getGenerationJob for the result",
        ),
};

const videoParamsSchema = {
    prompt: z.string().min(1).describe("Video prompt"),
    model: z
        .string()
        .optional()
        .describe("Video model (default: veo). Use listModels with type=video"),
    duration: z
        .number()
        .int()
        .min(1)
        .max(120)
        .optional()
        .describe("Video duration in seconds"),
    aspectRatio: z
        .string()
        .optional()
        .describe("Aspect ratio, for example 16:9 or 9:16"),
    resolution: resolutionSchema,
    // Match Gen GET /video/{prompt}: width/height derive aspect ratio when omitted.
    width: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            "Video width in pixels. With height, Gen derives the aspect ratio when aspectRatio is omitted",
        ),
    height: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            "Video height in pixels. With width, Gen derives the aspect ratio when aspectRatio is omitted",
        ),
    audio: z
        .boolean()
        .optional()
        .describe("Generate audio where the model supports it"),
    image: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe("Reference image URL or URLs for first/last video frames"),
    reference_images: z
        .array(z.string())
        .optional()
        .describe(
            "Public HTTP(S) image URLs for visual guidance where supported",
        ),
    reference_videos: z
        .array(z.string())
        .optional()
        .describe("Public HTTP(S) video URLs for motion or style guidance"),
    reference_audios: z
        .array(z.string())
        .optional()
        .describe(
            "Public HTTP(S) audio URLs for audio-driven video generation",
        ),
    task_type: z
        .enum(["auto", "reference", "edit", "extend"])
        .optional()
        .describe(
            "How to use the reference media: auto (default), reference, edit or extend. Gen rejects a value the model does not accept",
        ),
    quality: z
        .enum(["low", "medium", "high", "hd", "auto"])
        .optional()
        .describe(
            "Output quality where the model offers a choice. prunaai/p-video-edit renders a cheaper draft unless this is high or hd",
        ),
    seed: z.number().int().optional().describe("Random seed"),
    safe: z
        .union([z.string(), z.boolean()])
        .optional()
        .describe("Pollinations safety options"),
    async: z
        .boolean()
        .optional()
        .describe(
            "Return a job id immediately instead of waiting for the video; poll getGenerationJob for the result",
        ),
};

export const imageTools = [
    [
        "generateImage",
        "Generate or edit one image using any image model in the live Pollinations registry and return an unlisted media.pollinations.ai resource link. If the user requests a named model or provider, call listModels with type=image first and pass the matched canonical model name. To edit, provide an HTTP(S) reference in image.",
        imageParamsSchema,
        generateImage,
    ],
    [
        "generateVideo",
        "Generate one video and return an unlisted media.pollinations.ai resource link.",
        videoParamsSchema,
        generateVideo,
    ],
];
