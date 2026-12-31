import { z } from "zod";
import { fetchJson } from "../fetch.js";

const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function textOrNull(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed || null;
}

function truncate(value, max) {
    if (!value || value.length <= max) return value;
    return `${value.slice(0, max).trimEnd()}...`;
}

function numberOrNull(value) {
    return Number.isFinite(value) ? value : null;
}

function booleanOrNull(value) {
    return typeof value === "boolean" ? value : null;
}

function httpUrl(value) {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:"
            ? url.href
            : null;
    } catch {
        return null;
    }
}

function stringArray(value, max = 20) {
    if (!Array.isArray(value)) return [];
    return value
        .filter((entry) => typeof entry === "string" && entry.trim())
        .map((entry) => truncate(entry.trim(), 80))
        .slice(0, max);
}

export async function terraformModule({ namespace, name, provider }) {
    const parts = [namespace, name, provider];
    if (!parts.every((part) => PART.test(part)))
        throw new Error(
            "Use Terraform Registry namespace/name/provider parts with letters, digits, dots, underscores or hyphens.",
        );
    const url = `https://registry.terraform.io/v1/modules/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${encodeURIComponent(provider)}`;
    let data;
    try {
        data = await fetchJson(url);
    } catch (error) {
        if (/HTTP 404\b/.test(error.message))
            throw new Error(
                `Terraform Registry has no module "${namespace}/${name}/${provider}".`,
            );
        throw error;
    }
    if (
        !data ||
        typeof data !== "object" ||
        data.error ||
        typeof data.namespace !== "string" ||
        typeof data.name !== "string" ||
        typeof data.provider !== "string" ||
        typeof data.version !== "string"
    )
        throw new Error("Terraform Registry returned an unexpected response.");
    const versionCount = Array.isArray(data.versions)
        ? data.versions.length
        : null;
    return {
        namespace: data.namespace,
        name: data.name,
        provider: data.provider,
        version: data.version,
        owner: textOrNull(data.owner),
        description: truncate(textOrNull(data.description), 300),
        source: httpUrl(data.source),
        verified: booleanOrNull(data.verified),
        downloads: numberOrNull(data.downloads),
        publishedAt: textOrNull(data.published_at),
        providers: stringArray(data.providers),
        submoduleCount: Array.isArray(data.submodules)
            ? data.submodules.length
            : null,
        exampleCount: Array.isArray(data.examples)
            ? data.examples.length
            : null,
        versionCount,
        deprecation: textOrNull(data.deprecation),
        registryUrl: `https://registry.terraform.io/modules/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}/${encodeURIComponent(provider)}`,
    };
}

export const terraformTools = [
    [
        "terraform_module",
        "Look up a Terraform Registry module by namespace/name/provider, e.g. hashicorp/consul/aws. Returns the latest version, owner, description, source repository, verification, downloads, supported providers, docs counts and registry link. Covers public modules published to registry.terraform.io; private registry modules and arbitrary Git modules are not listed. No key needed.",
        {
            namespace: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .regex(PART)
                .describe("Registry namespace, e.g. hashicorp"),
            name: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .regex(PART)
                .describe("Module name, e.g. consul"),
            provider: z
                .string()
                .trim()
                .min(1)
                .max(64)
                .regex(PART)
                .describe("Target provider, e.g. aws"),
        },
        terraformModule,
    ],
];
