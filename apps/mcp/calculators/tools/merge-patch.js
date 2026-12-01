import { z } from "zod";

const MAX_DEPTH = 64;

function isPlainObject(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(input, label) {
    try {
        return JSON.parse(input);
    } catch (error) {
        throw new Error(`Invalid ${label} JSON: ${error.message}`);
    }
}

// Iterative depth check so deeply nested inputs are rejected before recursing.
function assertMaxDepth(root, label) {
    const stack = [[root, 0]];
    while (stack.length > 0) {
        const [value, depth] = stack.pop();
        if (typeof value !== "object" || value === null) continue;
        const nextDepth = depth + 1;
        if (nextDepth > MAX_DEPTH) {
            throw new Error(
                `${label} JSON nesting depth exceeds maximum of ${MAX_DEPTH}.`,
            );
        }
        if (Array.isArray(value)) {
            for (const item of value) stack.push([item, nextDepth]);
        } else {
            for (const key of Object.keys(value)) {
                stack.push([value[key], nextDepth]);
            }
        }
    }
}

// RFC 7386 Section 2: MergePatch(Target, Patch).
// Uses null-prototype objects so keys like "__proto__", "constructor", and
// "prototype" are handled as ordinary data properties without touching Object.prototype.
function mergePatch(target, patch) {
    if (!isPlainObject(patch)) return patch;
    const result = Object.create(null);
    if (isPlainObject(target)) {
        for (const key of Object.keys(target)) {
            result[key] = target[key];
        }
    }
    for (const key of Object.keys(patch)) {
        const value = patch[key];
        if (value === null) {
            delete result[key];
        } else {
            const existing = Object.hasOwn(result, key)
                ? result[key]
                : undefined;
            result[key] = mergePatch(existing, value);
        }
    }
    return result;
}

function jsonEqual(a, b) {
    if (a === b) return true;
    if (
        typeof a !== "object" ||
        a === null ||
        typeof b !== "object" ||
        b === null
    ) {
        return false;
    }
    const aIsArray = Array.isArray(a);
    if (aIsArray !== Array.isArray(b)) return false;
    if (aIsArray) {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i += 1) {
            if (!jsonEqual(a[i], b[i])) return false;
        }
        return true;
    }
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
        if (!Object.hasOwn(b, key) || !jsonEqual(a[key], b[key])) {
            return false;
        }
    }
    return true;
}

export const mergePatchTools = [
    [
        "json_merge_patch",
        "Apply an RFC 7386 JSON Merge Patch to a target JSON document, locally. Object patches recursively merge keys and remove keys set to null; non-object patches (arrays, primitives, null) replace the target directly. Returns the merged JSON value and whether it changed; no network or model calls.",
        {
            target: z
                .string()
                .min(1)
                .max(200000)
                .describe("Original JSON document as a JSON-encoded string."),
            patch: z
                .string()
                .min(1)
                .max(200000)
                .describe(
                    "RFC 7386 JSON Merge Patch as a JSON-encoded string.",
                ),
        },
        ({ target, patch }) => {
            const parsedTarget = parseJson(target, "target");
            const parsedPatch = parseJson(patch, "patch");
            assertMaxDepth(parsedTarget, "target");
            assertMaxDepth(parsedPatch, "patch");
            const result = mergePatch(parsedTarget, parsedPatch);
            return {
                result,
                changed: !jsonEqual(parsedTarget, result),
            };
        },
    ],
];
