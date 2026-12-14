/**
 * Sanitizes tool schemas for Gemini/Vertex AI compatibility.
 * Removes unsupported JSON Schema properties that cause 400 errors.
 *
 * See: https://github.com/Portkey-AI/gateway/issues/1473
 * Ref: https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/Schema
 */
import { HTTPException } from "hono/http-exception";
import type { TransformFn } from "../types.js";

export const MAX_SCHEMA_DEPTH = 32;
export const MAX_SCHEMA_NODES = 5_000;

// Allowlist: only properties supported by Vertex AI Schema pass through.
// See: https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1/Schema
const SUPPORTED = new Set([
    "type",
    "format",
    "title",
    "description",
    "nullable",
    "default",
    "items",
    "minItems",
    "maxItems",
    "enum",
    "properties",
    "propertyOrdering",
    "required",
    "minProperties",
    "maxProperties",
    "minimum",
    "maximum",
    "minLength",
    "maxLength",
    "pattern",
    "example",
    "anyOf",
    "additionalProperties",
    "$ref",
    "$defs",
]);

// Keys whose values are maps of field-name -> sub-schema (not schema keywords)
const PROPERTY_MAPS = new Set(["properties", "$defs"]);

function sanitize(
    obj: unknown,
    depth: number,
    state: { nodes: number },
): unknown {
    if (!obj || typeof obj !== "object") return obj;
    if (depth > MAX_SCHEMA_DEPTH) {
        throw new HTTPException(400, {
            message: `Tool parameter schema exceeds maximum nesting depth (${MAX_SCHEMA_DEPTH})`,
        });
    }
    state.nodes += 1;
    if (state.nodes > MAX_SCHEMA_NODES) {
        throw new HTTPException(400, {
            message: `Tool parameter schema exceeds maximum node count (${MAX_SCHEMA_NODES})`,
        });
    }
    if (Array.isArray(obj)) {
        return obj.map((item) => sanitize(item, depth + 1, state));
    }

    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
        if (!SUPPORTED.has(key)) continue;
        if (
            PROPERTY_MAPS.has(key) &&
            value &&
            typeof value === "object" &&
            !Array.isArray(value)
        ) {
            // Preserve all field names but sanitize each sub-schema
            const map: Record<string, unknown> = {};
            for (const [field, schema] of Object.entries(
                value as Record<string, unknown>,
            )) {
                map[field] = sanitize(schema, depth + 1, state);
            }
            result[key] = map;
        } else {
            result[key] =
                typeof value === "object"
                    ? sanitize(value, depth + 1, state)
                    : value;
        }
    }
    // Vertex requires `items` on arrays; `{}` keeps JSON Schema's "any item".
    if (result.type === "array" && !("items" in result)) result.items = {};
    return result;
}

interface Tool {
    type: string;
    function?: {
        parameters?: unknown;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

export const sanitizeToolSchemas: TransformFn = (messages, options) => {
    const state = { nodes: 0 };
    return {
        messages,
        options: {
            ...options,
            tools: options.tools?.map((tool) => {
                const typedTool = tool as Tool;
                return typedTool.type === "function" &&
                    typedTool.function?.parameters
                    ? {
                          ...typedTool,
                          function: {
                              ...typedTool.function,
                              parameters: sanitize(
                                  typedTool.function.parameters,
                                  0,
                                  state,
                              ),
                          },
                      }
                    : typedTool;
            }),
        },
    };
};
