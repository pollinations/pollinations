#!/usr/bin/env tsx

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = join(__dirname, "..", "..", "APIDOCS.md");
// The README's guide table; the docs website lists guides in its sidebar.
const README_PATH = join(__dirname, "..", "..", "README.md");
const INTRODUCTION_PATH = join(
    __dirname,
    "..",
    "src",
    "docs",
    "introduction.md",
);
const RECIPES_PATH = join(__dirname, "..", "src", "docs", "apidocs-recipes.md");
const OPENAPI_URL =
    process.env.OPENAPI_URL ||
    "https://gen.pollinations.ai/docs/open-api/generate-schema";

type Json = Record<string, unknown>;
type Schema = Json;
type Operation = Json;
export type Spec = {
    info: { title: string; description: string; version: string };
    openapi: string;
    servers: { url: string }[];
    tags?: { name: string; description?: string }[];
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, Schema> };
    "x-schema-sources"?: Record<string, boolean>;
};

const BASE_URL = "https://gen.pollinations.ai";
const SECTIONS = {
    start: { emoji: "🚀", title: "Getting Started" },
    contents: { emoji: "📑", title: "Contents" },
    endpoints: { emoji: "🛠️", title: "Endpoints" },
    schemas: { emoji: "🧩", title: "Schemas" },
    errors: { emoji: "⚠️", title: "Error Responses" },
} as const;

function sectionHeading(s: { emoji: string; title: string }): string {
    return `${s.emoji} ${s.title}`;
}
function sectionAnchor(s: { emoji: string; title: string }): string {
    return slug(sectionHeading(s));
}
const CALLOUT = {
    params: "⚙️ **Parameters**",
    body: "📥 **Request body**",
    response: "📤 **Response**",
    example: "💻 **Example**",
    fields: "🔎 **Fields**",
};

// ────────────────────────────────────────────────────────────────────────────
// Spec helpers
// ────────────────────────────────────────────────────────────────────────────

function asObj(v: unknown): Json {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {};
}
function asArr(v: unknown): unknown[] {
    return Array.isArray(v) ? v : [];
}
function asStr(v: unknown, fallback = ""): string {
    return typeof v === "string" ? v : fallback;
}

function deref(spec: Spec, schema: Schema): Schema {
    const ref = asStr(schema?.$ref);
    if (!ref) return schema;
    const parts = ref.replace(/^#\//, "").split("/");
    let cur: unknown = spec;
    for (const p of parts) cur = asObj(cur)[p];
    return asObj(cur);
}

function refName(schema: Schema): string | null {
    const ref = asStr(schema?.$ref);
    if (!ref) return null;
    const parts = ref.split("/");
    return parts[parts.length - 1] ?? null;
}

/**
 * Matches github-slugger: strips chars that aren't letters/numbers/spaces/dashes/underscores
 * (so emoji and VS-16 are removed), then converts whitespace to dashes. The space left
 * behind by a leading emoji becomes a leading dash — required for `#-section` anchors
 * to match GitHub's rendered heading IDs.
 */
function slug(s: string): string {
    return s
        .toLowerCase()
        .replace(/[^\p{Letter}\p{Number}\s_-]/gu, "")
        .replace(/\s+/g, "-");
}

function escapePipe(s: string): string {
    // Escape backslashes first so they don't compound when we escape pipes —
    // otherwise a literal `\` in a spec description becomes `\\|` which renders
    // as an escaped pipe, not as a backslash followed by a pipe. (CodeQL
    // js/incomplete-sanitization #164.)
    return s
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .replace(/\n+/g, " ")
        .trim();
}

// ────────────────────────────────────────────────────────────────────────────
// Type formatting
// ────────────────────────────────────────────────────────────────────────────

function formatType(schema: Schema | undefined): string {
    if (!schema) return "`any`";

    const ref = refName(schema);
    if (ref) return `[\`${ref}\`](#${slug(ref)})`;

    const anyOf = asArr(schema.anyOf);
    const oneOf = asArr(schema.oneOf);
    const union = anyOf.length ? anyOf : oneOf;
    if (union.length) {
        const nonNull = union.filter(
            (s) => asObj(s).type !== "null",
        ) as Schema[];
        const hasNull = nonNull.length !== union.length;
        const seen = new Set<string>();
        const parts: string[] = [];
        let alreadyNullable = false;
        for (const variant of nonNull) {
            const s = formatType(variant);
            if (s === "`null`" || s.endsWith("`null`")) alreadyNullable = true;
            if (!seen.has(s)) {
                seen.add(s);
                parts.push(s);
            }
        }
        if (hasNull && !alreadyNullable && !seen.has("`null`"))
            parts.push("`null`");
        return parts.length ? parts.join(" \\| ") : "`null`";
    }

    if (schema.const !== undefined) {
        return `\`"${schema.const}"\``;
    }

    const enumVals = asArr(schema.enum);
    if (enumVals.length > 0) {
        if (enumVals.length <= 5) {
            return enumVals.map((v) => `\`"${v}"\``).join(" \\| ");
        }
        const preview = enumVals
            .slice(0, 3)
            .map((v) => `\`"${v}"\``)
            .join(", ");
        return `enum (${enumVals.length}) — ${preview}, …`;
    }

    const type = asStr(schema.type);
    if (type === "array") {
        return `${formatType(asObj(schema.items))}[]`;
    }
    if (type === "string") {
        const fmt = asStr(schema.format);
        return fmt ? `\`string · ${fmt}\`` : "`string`";
    }
    if (type === "integer" || type === "number") return `\`${type}\``;
    if (type === "boolean") return "`boolean`";
    if (type === "null") return "`null`";
    if (type === "object" || schema.properties) return "`object`";
    return "`any`";
}

// ────────────────────────────────────────────────────────────────────────────
// Field table — flattens 1 level of nested objects with dotted paths
// ────────────────────────────────────────────────────────────────────────────

type Row = {
    name: string;
    type: string;
    required: boolean;
    description: string;
    extras: string[];
};

const JS_MAX_INT = 9007199254740991;
const JS_MIN_INT = -9007199254740991;

function collectExtras(prop: Schema): string[] {
    const extras: string[] = [];
    if (prop.default !== undefined)
        extras.push(`default: \`${JSON.stringify(prop.default)}\``);
    const min = prop.minimum as number | undefined;
    const max = prop.maximum as number | undefined;
    const minMeaningful = min !== undefined && min !== JS_MIN_INT && min !== 0;
    const maxMeaningful = max !== undefined && max !== JS_MAX_INT;
    if (minMeaningful && maxMeaningful) extras.push(`range: \`${min}…${max}\``);
    else if (minMeaningful) extras.push(`min: \`${min}\``);
    else if (maxMeaningful) extras.push(`max: \`${max}\``);
    const mn = prop.minLength as number | undefined;
    const mx = prop.maxLength as number | undefined;
    if (mn !== undefined && mx !== undefined)
        extras.push(`length: \`${mn}…${mx}\``);
    else if (mx !== undefined) extras.push(`max length: \`${mx}\``);
    return extras;
}

function collectRows(
    spec: Spec,
    schema: Schema | undefined,
    parent = "",
    depth = 0,
): Row[] {
    if (!schema) return [];
    const resolved = refName(schema) ? deref(spec, schema) : schema;
    const props = asObj(resolved.properties);
    const required = new Set(asArr(resolved.required) as string[]);
    const rows: Row[] = [];

    for (const [name, raw] of Object.entries(props)) {
        const prop = asObj(raw);
        const path = parent ? `${parent}.${name}` : name;
        const extras = collectExtras(prop);

        rows.push({
            name: path,
            type: formatType(prop),
            required: required.has(name),
            description: asStr(prop.description),
            extras,
        });

        // One level of inline expansion for nested objects (not refs)
        if (depth < 1 && !refName(prop)) {
            if (prop.type === "object" && prop.properties) {
                rows.push(...collectRows(spec, prop, path, depth + 1));
            } else if (
                prop.type === "array" &&
                asObj(prop.items).type === "object" &&
                asObj(prop.items).properties
            ) {
                rows.push(
                    ...collectRows(
                        spec,
                        asObj(prop.items),
                        `${path}[]`,
                        depth + 1,
                    ),
                );
            }
        }
    }
    return rows;
}

function renderRowsTable(rows: Row[]): string {
    if (rows.length === 0) return "";
    const out: string[] = [];
    out.push("| Field | Type | Description |");
    out.push("|---|---|---|");
    for (const r of rows) {
        const name = `\`${r.name}\`${r.required ? " *" : ""}`;
        const pieces = [r.description, ...r.extras].filter(Boolean);
        const desc = pieces.join(" · ");
        out.push(`| ${name} | ${r.type} | ${escapePipe(desc) || "—"} |`);
    }
    out.push("");
    out.push("<sub>`*` = required field</sub>");
    return out.join("\n");
}

function renderParamsTable(_spec: Spec, params: Schema[]): string {
    if (params.length === 0) return "";
    const out: string[] = [];
    out.push("| Param | In | Type | Description |");
    out.push("|---|---|---|---|");
    for (const raw of params) {
        const p = asObj(raw);
        const name = asStr(p.name);
        const inLoc = asStr(p.in);
        const required = p.required === true;
        const schema = asObj(p.schema);
        const desc = asStr(p.description) || asStr(schema.description);
        const extras = collectExtras(schema);
        const cell = [desc, ...extras].filter(Boolean).join(" · ");
        out.push(
            `| \`${name}\`${required ? " *" : ""} | \`${inLoc}\` | ${formatType(schema)} | ${escapePipe(cell) || "—"} |`,
        );
    }
    out.push("");
    out.push("<sub>`*` = required parameter</sub>");
    return out.join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// Example synthesis
// ────────────────────────────────────────────────────────────────────────────

function pickExample(
    spec: Spec,
    schema: Schema | undefined,
    // `placeholders` fills strings without an example so response examples
    // keep required fields such as `id`; request bodies stay runnable without it.
    opts: { compact?: boolean; placeholders?: boolean } = {},
): unknown {
    if (!schema) return undefined;
    const resolved = refName(schema) ? deref(spec, schema) : schema;
    if (resolved.example !== undefined) return resolved.example;
    if (resolved.const !== undefined) return resolved.const;

    const union = asArr(resolved.anyOf).length
        ? asArr(resolved.anyOf)
        : asArr(resolved.oneOf);
    if (union.length) {
        for (const u of union) {
            if (asObj(u).type === "null") continue;
            const ex = pickExample(spec, asObj(u), opts);
            if (ex !== undefined) return ex;
        }
    }

    const enumVals = asArr(resolved.enum);
    if (enumVals.length) return enumVals[0];

    if (resolved.default !== undefined) return resolved.default;

    // Nullable fields use `type: ["string", "null"]`.
    const type = asStr(
        asArr(resolved.type).find((t) => t !== "null") ?? resolved.type,
    );
    if (type === "object" || resolved.properties) {
        const props = asObj(resolved.properties);
        const required = new Set(asArr(resolved.required) as string[]);
        const out: Json = {};
        for (const [k, v] of Object.entries(props)) {
            const propSchema = asObj(v);
            const isRequired = required.has(k);
            const hasExample = propSchema.example !== undefined;
            if (opts.compact && !isRequired) continue;
            if (!isRequired && !hasExample) continue;
            const ex = pickExample(spec, propSchema, opts);
            if (ex !== undefined) out[k] = ex;
        }
        return Object.keys(out).length ? out : undefined;
    }
    if (type === "array") {
        const itemEx = pickExample(spec, asObj(resolved.items), opts);
        return itemEx !== undefined ? [itemEx] : undefined;
    }
    if (type === "string") {
        if (asStr(resolved.format) === "date-time")
            return "2026-01-01T00:00:00Z";
        return opts.placeholders ? "string" : undefined;
    }
    return undefined;
}

function isMeaningfulExample(ex: unknown): boolean {
    if (ex === undefined || ex === null) return false;
    if (typeof ex !== "object") return true;
    if (Array.isArray(ex)) return ex.length > 0 && ex.some(isMeaningfulExample);
    return Object.keys(ex as object).length > 0;
}

/** Stricter than isMeaningfulExample — skip single-key objects that are just defaults. */
function isResponseExampleWorthwhile(ex: unknown): boolean {
    if (!isMeaningfulExample(ex)) return false;
    if (typeof ex === "object" && !Array.isArray(ex)) {
        return Object.keys(ex as object).length >= 2;
    }
    return true;
}

function operationBaseUrl(spec: Spec, path: string, op: Operation): string {
    const pathItem = asObj(spec.paths[path]);
    const server = [op.servers, pathItem.servers, spec.servers]
        .flatMap(asArr)
        .map(asObj)
        .map((item) => asStr(item.url))
        .find(Boolean);
    return (server || BASE_URL).replace(/\/$/, "");
}

// ────────────────────────────────────────────────────────────────────────────
// Curl example
// ────────────────────────────────────────────────────────────────────────────

export function buildCurl(
    spec: Spec,
    method: string,
    path: string,
    op: Operation,
): string {
    const upperMethod = method.toUpperCase();
    const params = visibleParams(path, asArr(op.parameters) as Schema[]);
    const queryParams = params.filter((p) => asObj(p).in === "query");
    const pathParams = params.filter((p) => asObj(p).in === "path");
    let url = `${operationBaseUrl(spec, path, op)}${path}`;
    // Prefer schema examples; resource IDs need a fallback for their route.
    // Unresolved required values remain visible for the example guard.
    url = url.replace(/{(\w+)}/g, (_match, name: string) => {
        const param = pathParams.find((p) => asStr(asObj(p).name) === name);
        const ex =
            pickExample(spec, asObj(asObj(param).schema)) ??
            PATH_PARAM_EXAMPLES[path]?.[name];
        return ex !== undefined ? encodeURIComponent(String(ex)) : `:${name}`;
    });
    // The /image and /video routes share a query schema whose `model` default
    // is an image model. Override so the video example uses a video model.
    const queryOverrides: Record<string, string> = path.startsWith("/video/")
        ? { model: "google/veo-3.1-fast" }
        : path === "/media"
          ? { tag: "my-gallery" }
          : {};
    // Keep examples short, but never drop a required parameter because of
    // its position or fill an optional one with an unusable placeholder.
    let optionalCount = 0;
    const queryStr = queryParams
        .flatMap((p) => {
            const name = asStr(p.name);
            const ex =
                queryOverrides[name] ?? pickExample(spec, asObj(p.schema));
            if (ex === undefined || ex === null) return [];
            if (p.required !== true && optionalCount++ >= 2) return [];
            return [`${name}=${encodeURIComponent(String(ex))}`];
        })
        .join("&");
    if (queryStr) url = `${url}?${queryStr}`;

    // An empty `security: []` on an operation overrides the global auth
    // requirement — public endpoints (e.g. media retrieval) must not show an
    // Authorization header in their curl example. We also pin a fallback list
    // of public read paths so docs stay correct while the upstream media spec
    // is being redeployed with the explicit `security: []` setting.
    const opSecurity = op.security;
    const isPublic =
        (Array.isArray(opSecurity) && opSecurity.length === 0) ||
        isPublicMediaRead(method, path);

    const segments: string[] = [
        `curl${upperMethod !== "GET" ? ` -X ${upperMethod}` : ""} "${url}"`,
    ];
    if (!isPublic) {
        segments.push(`-H "Authorization: Bearer $POLLINATIONS_KEY"`);
    }

    const reqBody = asObj(op.requestBody);
    const reqContent = asObj(reqBody.content);
    const operationId = asStr(op.operationId);
    const jsonBody = asObj(reqContent["application/json"]);
    const multipartBody = asObj(reqContent["multipart/form-data"]);

    const curatedMultipart = CURATED_MULTIPART[operationId];

    if (curatedMultipart) {
        for (const [name, value] of curatedMultipart) {
            segments.push(`-F "${name}=${value}"`);
        }
    } else if (jsonBody.schema) {
        const ex =
            CURATED_BODIES[operationId] ??
            pickExample(spec, asObj(jsonBody.schema), { compact: true });
        if (isMeaningfulExample(ex)) {
            segments.push(`-H "Content-Type: application/json"`);
            segments.push(`-d '${JSON.stringify(ex)}'`);
        }
    } else if (multipartBody.schema) {
        const fields = buildMultipartFields(spec, asObj(multipartBody.schema));
        for (const [name, value] of fields) {
            segments.push(`-F "${name}=${value}"`);
        }
    } else if (CURATED_BODIES[operationId]) {
        // Fallback: spec has no requestBody but we have a curated JSON example.
        segments.push(`-H "Content-Type: application/json"`);
        segments.push(`-d '${JSON.stringify(CURATED_BODIES[operationId])}'`);
    }

    return segments.join(" \\\n  ");
}

function isPublicMediaRead(method: string, path: string): boolean {
    const lower = method.toLowerCase();
    if (lower !== "get" && lower !== "head") return false;
    return path === "/{id}" || path === "/{id}/metadata" || path === "/media";
}

/**
 * Synthesize multipart form-data fields from a schema. File-like fields
 * (`string · binary`) become `@./path` placeholders; scalar fields use any
 * example/default from the schema.
 */
function buildMultipartFields(
    spec: Spec,
    schema: Schema,
): Array<[string, string]> {
    const resolved = refName(schema) ? deref(spec, schema) : schema;
    const props = asObj(resolved.properties);
    const required = new Set(asArr(resolved.required) as string[]);
    const fields: Array<[string, string]> = [];
    for (const [name, raw] of Object.entries(props)) {
        const prop = asObj(raw);
        if (!required.has(name)) continue;
        if (asStr(prop.format) === "binary") {
            const ext = guessFileExtension(name, asStr(prop.contentMediaType));
            fields.push([name, `@./input.${ext}`]);
            continue;
        }
        const ex = pickExample(spec, prop);
        if (ex !== undefined)
            fields.push([name, typeof ex === "string" ? ex : String(ex)]);
    }
    return fields;
}

function guessFileExtension(fieldName: string, mediaType: string): string {
    if (mediaType.startsWith("image/")) return mediaType.split("/")[1] || "png";
    if (mediaType.startsWith("audio/")) return mediaType.split("/")[1] || "mp3";
    if (mediaType.startsWith("video/")) return mediaType.split("/")[1] || "mp4";
    if (fieldName.includes("image")) return "png";
    if (fieldName.includes("audio")) return "mp3";
    if (fieldName.includes("video")) return "mp4";
    return "bin";
}

// ────────────────────────────────────────────────────────────────────────────
// Endpoint rendering
// ────────────────────────────────────────────────────────────────────────────

export function renderEndpoint(
    spec: Spec,
    method: string,
    path: string,
    op: Operation,
): string {
    const out: string[] = [];
    const summary = asStr(op.summary) || asStr(op.operationId);
    out.push(`#### \`${method.toUpperCase()}\` \`${path}\` — ${summary}`);
    out.push("");

    const desc = asStr(op.description);
    if (desc) {
        out.push(desc);
        out.push("");
    }

    // Parameters
    const params = visibleParams(path, asArr(op.parameters) as Schema[]);
    if (params.length) {
        out.push(CALLOUT.params);
        out.push("");
        out.push(renderParamsTable(spec, params));
        out.push("");
    }

    // Request body
    const reqBody = asObj(op.requestBody);
    const reqContent = asObj(reqBody.content);
    const jsonBody = asObj(reqContent["application/json"]);
    const multipartBody = asObj(reqContent["multipart/form-data"]);
    const bodyContent = jsonBody.schema
        ? jsonBody
        : multipartBody.schema
          ? multipartBody
          : null;
    const bodyMime = jsonBody.schema
        ? "application/json"
        : multipartBody.schema
          ? "multipart/form-data"
          : null;
    if (bodyContent && bodyMime) {
        out.push(`${CALLOUT.body} · \`${bodyMime}\``);
        out.push("");
        const schema = deref(spec, asObj(bodyContent.schema));
        const variants = asArr(schema.oneOf ?? schema.anyOf).map((variant) =>
            deref(spec, asObj(variant)),
        );
        const tables = variants.map((variant) => collectRows(spec, variant));
        const shared = (tables[0] ?? []).filter((row) =>
            tables.every((table) =>
                table.some(
                    (other) => JSON.stringify(other) === JSON.stringify(row),
                ),
            ),
        );
        const sharedNames = new Set(shared.map((row) => row.name));
        const rows = [...collectRows(spec, schema), ...shared];
        if (rows.length) {
            out.push(renderRowsTable(rows));
            out.push("");
        }
        const discriminator = Object.keys(asObj(variants[0]?.properties)).find(
            (name) => {
                const values = variants.map((variant) => {
                    const prop = asObj(asObj(variant.properties)[name]);
                    return prop.const === undefined
                        ? asArr(prop.enum)
                        : [prop.const];
                });
                const all = values.flat().map((value) => JSON.stringify(value));
                return (
                    values.every((group) => group.length > 0) &&
                    new Set(all).size === all.length
                );
            },
        );
        for (const [index, variant] of variants.entries()) {
            const label = discriminator
                ? ` · \`${discriminator}\`: ${formatType(asObj(asObj(variant.properties)[discriminator]))}`
                : "";
            out.push(`**Alternative ${index + 1}**${label}`, "");
            out.push(
                renderRowsTable(
                    tables[index].filter((row) => !sharedNames.has(row.name)),
                ),
                "",
            );
        }
    }

    // Responses — render 2xx and protocol upgrades (errors have their own section)
    const responses = asObj(op.responses);
    const successCodes = Object.keys(responses).filter(
        (c) => c === "101" || /^2\d{2}$/.test(c),
    );
    for (const code of successCodes) {
        const r = asObj(responses[code]);
        const content = asObj(r.content);
        const mimes = Object.keys(content);
        const respDesc = asStr(r.description);
        if (mimes.length === 0) {
            out.push(`${CALLOUT.response} · \`${code}\` — ${respDesc || "OK"}`);
            out.push("");
            continue;
        }
        // Find a JSON-ish mime to render a schema for; list all mimes inline.
        const primary =
            mimes.find((m) => m.includes("json")) ||
            mimes.find((m) => m.includes("multipart")) ||
            mimes[0];
        const mimeList = mimes.map((m) => `\`${m}\``).join(", ");
        out.push(
            `${CALLOUT.response} · \`${code}\` · ${mimeList}${respDesc ? ` — ${respDesc}` : ""}`,
        );
        out.push("");
        const entry = asObj(content[primary]);
        const schema = asObj(entry.schema);
        const ref = refName(schema);
        if (ref) {
            out.push(`Returns [\`${ref}\`](#${slug(ref)}).`);
            out.push("");
        } else if (Object.keys(schema).length) {
            const rows = collectRows(spec, schema);
            if (rows.length) {
                out.push(renderRowsTable(rows));
                out.push("");
            }
        }
    }

    // Example
    out.push(CALLOUT.example);
    out.push("");
    out.push("```bash");
    out.push(buildCurl(spec, method, path, op));
    out.push("```");
    out.push("");

    // Response example: prefer the media-type example injected by
    // injectSamples() (RESPONSE_EXAMPLES), fall back to schema synthesis.
    const firstOk = successCodes.find((code) => code !== "101");
    if (firstOk) {
        const r = asObj(responses[firstOk]);
        const jsonResp = asObj(asObj(r.content)["application/json"]);
        const ex =
            jsonResp.example !== undefined
                ? jsonResp.example
                : jsonResp.schema
                  ? pickExample(spec, asObj(jsonResp.schema), {
                        placeholders: true,
                    })
                  : undefined;
        if (isResponseExampleWorthwhile(ex)) {
            out.push("```json");
            out.push(JSON.stringify(ex, null, 2));
            out.push("```");
            out.push("");
        }
    }

    return out.join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// Schema component rendering
// ────────────────────────────────────────────────────────────────────────────

function renderSchema(spec: Spec, name: string, schema: Schema): string {
    const out: string[] = [];
    out.push(`### \`${name}\``);
    out.push("");
    const desc = asStr(schema.description);
    if (desc) {
        out.push(desc);
        out.push("");
    }
    const type = asStr(schema.type);
    const enumVals = asArr(schema.enum);
    const union = asArr(schema.oneOf).length
        ? asArr(schema.oneOf)
        : asArr(schema.anyOf);

    if (enumVals.length) {
        out.push(`**Type:** ${formatType(schema)}`);
        out.push("");
    } else if (schema.properties) {
        const rows = collectRows(spec, schema);
        if (rows.length) {
            out.push(renderRowsTable(rows));
            out.push("");
        }
    } else if (union.length) {
        out.push("**Union type.** One of:");
        out.push("");
        for (const variant of union as Schema[]) {
            const v = asObj(variant);
            const vRef = refName(v);
            if (vRef) {
                out.push(`- [\`${vRef}\`](#${slug(vRef)})`);
            } else if (v.properties) {
                const tag = asObj(asObj(v.properties).type);
                const tagConst = tag.const;
                const tagEnum = asArr(tag.enum);
                let label: string;
                if (tagConst !== undefined) label = `\`type: "${tagConst}"\``;
                else if (tagEnum.length) label = `\`type: "${tagEnum[0]}"\``;
                else label = formatType(v);
                const props = Object.keys(asObj(v.properties))
                    .filter((k) => k !== "type")
                    .map((k) => `\`${k}\``)
                    .join(", ");
                out.push(`- ${label}${props ? ` — fields: ${props}` : ""}`);
            } else {
                out.push(`- ${formatType(v)}`);
            }
        }
        out.push("");
    } else if (type) {
        out.push(`**Type:** ${formatType(schema)}`);
        out.push("");
    }
    return out.join("\n");
}

// ────────────────────────────────────────────────────────────────────────────
// Top-level document
// ────────────────────────────────────────────────────────────────────────────

function renderHeader(spec: Spec): string {
    const out: string[] = [];
    // Logo block replaces the text H1. The two SVGs are designed for light/dark
    // backgrounds; GitHub respects prefers-color-scheme on <picture><source>.
    // `alt` carries the semantic title so screen readers and feeds still get it.
    out.push("<picture>");
    out.push(
        '  <source media="(prefers-color-scheme: dark)" srcset="packages/ui/src/brand/lockup-horizontal-white.svg">',
    );
    out.push(
        '  <img alt="Pollinations" src="packages/ui/src/brand/lockup-horizontal-black.svg" width="420">',
    );
    out.push("</picture>");
    out.push("");
    out.push(loadIntroductionTagline());
    out.push("");
    out.push("# API docs");
    out.push("");
    out.push(`Also available at [${BASE_URL}/docs](${BASE_URL}/docs)`);
    out.push("");
    out.push(
        `**Version:** \`${spec.info.version}\` · **OpenAPI:** \`${spec.openapi}\` · **Base URL:** \`${BASE_URL}\``,
    );
    return out.join("\n");
}

function loadIntroductionTagline(): string {
    const introduction = readFileSync(INTRODUCTION_PATH, "utf8");
    const tagline = introduction
        .split("\n")
        .find((line) => line.trim().startsWith(">"))
        ?.trim();
    if (!tagline) {
        throw new Error(`Missing blockquote tagline in ${INTRODUCTION_PATH}`);
    }
    return tagline;
}

function renderGettingStarted(): string {
    const guides = readFileSync(README_PATH, "utf8")
        .split("\n## Guides\n")[1]
        ?.split("\n## ")[0]
        .trim();
    if (!guides) throw new Error(`Missing Guides section in ${README_PATH}`);
    return `## ${sectionHeading(SECTIONS.start)}

**1. Get an API key** at [enter.pollinations.ai](https://enter.pollinations.ai/keys). Use the key type for your environment:

- \`sk_*\` — secret key for backend use. Never ship it in a browser, mobile app, or repository.
- \`pk_*\` App Key — public OAuth client ID for Pollinations Pay. Use it to obtain a scoped user \`sk_*\`; a \`pk_*\` sent as a key gets \`401\`.

**2. Send the key** in the \`Authorization\` header (or as \`?key=\` query param for GET endpoints):

\`\`\`bash
curl ${BASE_URL}/v1/models \\
  -H "Authorization: Bearer $POLLINATIONS_KEY"
\`\`\`

**3. Pick an endpoint** from the [${sectionHeading(SECTIONS.contents)}](#${sectionAnchor(SECTIONS.contents)}) below.

## Guides

${guides}`;
}

function renderTableOfContents(
    spec: Spec,
    byTag: Map<string, { method: string; path: string; op: Operation }[]>,
    recipeHeadings: string[],
): string {
    const out: string[] = [];
    out.push(`## ${sectionHeading(SECTIONS.contents)}`);
    out.push("");
    out.push(
        `- [${sectionHeading(SECTIONS.start)}](#${sectionAnchor(SECTIONS.start)})`,
    );
    out.push("- [Guides](#guides)");
    for (const heading of recipeHeadings) {
        out.push(`- [${heading}](#${slug(heading)})`);
    }
    out.push(
        `- [${sectionHeading(SECTIONS.endpoints)}](#${sectionAnchor(SECTIONS.endpoints)})`,
    );
    for (const tag of byTag.keys()) {
        out.push(`  - [${tag}](#${slug(tag)})`);
    }
    out.push(
        `- [${sectionHeading(SECTIONS.errors)}](#${sectionAnchor(SECTIONS.errors)})`,
    );
    if (Object.keys(asObj(spec.components?.schemas)).length) {
        out.push(
            `- [${sectionHeading(SECTIONS.schemas)}](#${sectionAnchor(SECTIONS.schemas)})`,
        );
    }
    return out.join("\n");
}

/**
 * Load the static recipes markdown (auth, SDK quickstart, streaming, vision,
 * multipart uploads). Returns the raw content plus the H2 headings parsed out
 * of it so the TOC can link to each section.
 */
function loadRecipes(): { content: string; headings: string[] } {
    let content: string;
    try {
        content = readFileSync(RECIPES_PATH, "utf8").trim();
    } catch (err) {
        console.warn(
            `⚠️  Skipping recipes — could not read ${RECIPES_PATH}: ${(err as Error).message}`,
        );
        return { content: "", headings: [] };
    }
    const headings: string[] = [];
    for (const line of content.split("\n")) {
        const m = line.match(/^##\s+(.+)$/);
        if (m) headings.push(m[1].trim());
    }
    return { content, headings };
}

function renderEndpoints(
    spec: Spec,
    byTag: Map<string, { method: string; path: string; op: Operation }[]>,
): string {
    const out: string[] = [];
    out.push(`## ${sectionHeading(SECTIONS.endpoints)}`);
    out.push("");
    for (const [tag, ops] of byTag) {
        out.push(`### ${tag}`);
        out.push("");
        const description = spec.tags?.find(
            (item) => item.name === tag,
        )?.description;
        if (description) {
            out.push(description.trim());
            out.push("");
        }
        for (const { method, path, op } of ops) {
            out.push(renderEndpoint(spec, method, path, op));
            out.push("---");
            out.push("");
        }
        // Trim trailing rule
        while (out[out.length - 1] === "" || out[out.length - 1] === "---")
            out.pop();
        out.push("");
    }
    return out.join("\n");
}

function renderSchemas(spec: Spec): string {
    const schemas = asObj(spec.components?.schemas);
    const names = Object.keys(schemas);
    if (names.length === 0) return "";
    const out: string[] = [];
    out.push(`## ${sectionHeading(SECTIONS.schemas)}`);
    out.push("");
    out.push(
        "Reusable request/response objects referenced from the endpoints above.",
    );
    out.push("");
    for (const name of names.sort()) {
        out.push(renderSchema(spec, name, asObj(schemas[name])));
    }
    return out.join("\n");
}

function renderErrorResponses(): string {
    return `## ${sectionHeading(SECTIONS.errors)}

Pollinations HTTP errors usually use this envelope. A refused realtime WebSocket upgrade can carry the provider's HTTP status and body.

\`\`\`json
{
  "status": 400,
  "success": false,
  "error": {
    "code": "BAD_REQUEST",
    "message": "Description of what went wrong",
    "timestamp": "2026-01-01T00:00:00.000Z",
    "details": { "name": "ValidationError" },
    "requestId": "req_abc123"
  }
}
\`\`\`

| Status | Code | Description |
|---|---|---|
| \`400\` | \`BAD_REQUEST\` | Invalid input. \`details\` includes \`formErrors\` and \`fieldErrors\` for validation failures. |
| \`400\` | \`invalid_image_url\` | A supplied image URL is malformed, not HTTP(S), points at a private or credentialed host, or redirects. Provide a direct public image URL. |
| \`400\` | \`failed_to_download_image\` | A supplied image URL could not be downloaded — host unreachable, DNS failure, a non-2xx response from the image host, or a body that ended mid-read. The host's status is reported in \`details.upstreamStatus\`. |
| \`400\` | \`image_too_large\` | A supplied image exceeds the per-image size cap, or the request exceeds the per-request image size or count cap. |
| \`400\` | \`unsupported_image_media_type\` | A supplied image declares no media type and could not be recognized from its content. A declared media type is forwarded to the provider as-is, so whether a given format is usable is answered by the provider, not here. |
| \`400\` | \`content_blocked\` | The input safety check blocked the request before generation — enabled via \`safe\` / the \`Pollinations-Safe\` header, or required by the model (\`required_safety\`). \`message\` names the triggered categories, e.g. \`Request blocked by safety filter: sexual\`. Change the input rather than retrying it. |
| \`401\` | \`UNAUTHORIZED\` | Missing or invalid API key. Provide via \`Authorization: Bearer <key>\` header or \`?key=<key>\` query param. |
| \`402\` | \`KEY_BUDGET_EXHAUSTED\` | Increase the key budget or wait for a pending reservation to settle. |
| \`402\` | \`INSUFFICIENT_BALANCE\` | One eligible balance must cover the estimate. Paid-only models require paid balance. |
| \`402\` | \`QUEST_POLLEN_ONLY\` | Allow this key to use paid balance, or earn Quest balance if the model accepts it. |
| \`402\` | \`QUEST_POLLEN_RESTRICTED\` | Unlock the Quest balance with a first purchase, or contact support. |
| \`402\` | \`PAYMENT_REQUIRED\` | Other payment requirement. Read \`error.message\` for details. |
| \`403\` | \`FORBIDDEN\` | Access denied — insufficient permissions or paid-model access for this model. |
| \`404\` | \`NOT_FOUND\` | Resource not found. |
| \`405\` | \`METHOD_NOT_ALLOWED\` | HTTP method not supported on this route. |
| \`409\` | \`CONFLICT\` | Request conflicts with current resource state (e.g. duplicate key name). |
| \`422\` | \`UNPROCESSABLE_ENTITY\` | Request was well-formed but semantically invalid — typically a model rejection or unsupported parameter combination. |
| \`422\` | \`content_policy_violation\` | Prompt, input, or generated content was blocked by content moderation. Adjust the input and retry. |
| \`429\` | \`RATE_LIMITED\` | Too many requests. Slow down. |
| \`500\` | \`INTERNAL_ERROR\` | Server error. We're on it. |
| \`502\` | \`BAD_GATEWAY\` | Upstream provider returned an unexpected error (auth, billing). |
| \`503\` | \`SERVICE_UNAVAILABLE\` | Temporarily unavailable — usually the safety/balance check service is degraded. Retry with backoff. |`;
}

// ────────────────────────────────────────────────────────────────────────────
// Spec preprocessing
// ────────────────────────────────────────────────────────────────────────────

/** Replace long enum arrays with a description pointing to /models. */
export function simplifyModelEnums(spec: Spec): void {
    for (const methods of Object.values(asObj(spec.paths))) {
        for (const op of Object.values(asObj(methods))) {
            const operation = asObj(op);
            for (const param of asArr(operation.parameters)) {
                const parameter = asObj(param);
                const schema = asObj(parameter.schema);
                const enumValues = asArr(schema.enum);
                if (enumValues.length > 15) {
                    const examples = enumValues.slice(0, 5).join(", ");
                    schema.description = `${asStr(parameter.description) || asStr(parameter.name) || "Model"}. Examples: ${examples}. See /image/models, /text/models, or /audio/models for full list.`;
                    delete schema.enum;
                }
            }
        }
    }
}

// `/alpha/decisions` and its alias `/v1/systemone` take the same body.
const DECISION_EXAMPLE: Json = {
    state: "My payouts have been failing for 3 days.",
    questions: {
        is_urgent: {
            type: "noul",
            instructions: "Does this convey urgency?",
        },
    },
};

/**
 * Curated request-body examples for operations whose schemas are too complex
 * to synthesize a meaningful sample from (deeply nested unions, oneOf variants).
 * Keyed by operationId.
 */
const CURATED_BODIES: Record<string, Json> = {
    postV1ChatCompletions: {
        model: "openai/gpt-5.4-nano",
        messages: [{ role: "user", content: "Hello!" }],
    },
    postV1Responses: {
        model: "openai/gpt-5.4-nano",
        input: "Hello!",
    },
    postV1Messages: {
        model: "openai/gpt-5.4-nano",
        max_tokens: 1024,
        messages: [{ role: "user", content: "Hello" }],
    },
    postAlphaDecisions: DECISION_EXAMPLE,
    postV1Systemone: DECISION_EXAMPLE,
    postV1ImagesGenerations: {
        prompt: "a serene mountain landscape at sunset",
        model: "black-forest-labs/flux.1-schnell",
        size: "1024x1024",
    },
    postText: {
        messages: [{ role: "user", content: "Hello!" }],
        model: "openai/gpt-5.4-nano",
    },
    postAccountKeys: {
        name: "my-app-backend",
        type: "secret",
        allowedModels: [
            "openai/gpt-5.4-nano",
            "black-forest-labs/flux.1-schnell",
        ],
        pollenBudget: 100,
    },
    patchAccountKeysById: { name: "my-renamed-key" },
    postV1AudioSpeech: {
        input: "Hello world",
        voice: "nova",
    },
    postV1AudioSpeechWithTimestamps: {
        input: "Hello world",
        voice: "nova",
    },
    postAccountMyModels: {
        name: "my-community-model",
        title: "My Community Model",
        api: "chat_completions",
        url: "https://api.example.com/v1/chat/completions",
        bearerToken: "sk-upstream-token",
    },
    postAccountMyModelsProvider: {
        name: "My Provider",
        url: "https://api.example.com",
    },
    postAccountMyModelsModels: {
        baseUrl: "https://api.example.com/v1",
        bearerToken: "sk-upstream-token",
    },
    postAccountMyModelsTest: {
        api: "chat_completions",
        url: "https://api.example.com/v1/chat/completions",
        bearerToken: "sk-upstream-token",
        model: "llama-3.3-70b",
    },
    postAccountMyModelsByIdUpdate: {
        description: "Updated model description",
    },
    postAccountMyModelsEndpointAgents: {
        name: "my-agent",
        title: "My Agent",
        api: "responses",
        url: "https://agent.example.com/v1/responses",
    },
    postAccountAgents: {
        name: "my-agent",
        title: "My Agent",
        systemPrompt: "You are a helpful assistant.",
        baseModel: "openai/gpt-5.4-nano",
        mcpServers: ["pollinations"],
    },
    patchAccountAgentsById: {
        systemPrompt: "You are a concise assistant.",
        baseModel: "openai/gpt-5.4-nano",
        mcpServers: ["pollinations"],
    },
    postAccountIntegrations: {
        toolkit: "github",
    },
    postAccountMcpServers: {
        name: "my-server",
        url: "https://mcp.example.com/mcp",
        header: { name: "Authorization", value: "Bearer my-server-token" },
    },
    post3dByPrompt: {
        model: "hyper3d/rodin-2.5",
    },
};

/**
 * Curated path-parameter values for parameters whose schemas don't carry a
 * useful `example`. Resource IDs are illustrative and must be replaced with
 * an ID returned by the matching create/list operation. Keyed by path.
 */
const RESOURCE_ID_EXAMPLE = "550e8400-e29b-41d4-a716-446655440000";
const PATH_PARAM_EXAMPLES: Record<string, Record<string, string>> = {
    "/{id}": { id: RESOURCE_ID_EXAMPLE },
    "/{id}/metadata": { id: RESOURCE_ID_EXAMPLE },
    "/media/{id}": { id: RESOURCE_ID_EXAMPLE },
    "/account/keys/{id}": { id: "key_abc123" },
    "/account/keys/{id}/rotate": { id: "key_abc123" },
    "/api/x402/keys/{packKey}": { packKey: "0.50" },
    "/account/integrations/{id}": { id: "ca_abc123" },
    "/account/mcp-servers/{name}": { name: "my-server" },
    "/account/agents/{id}": { id: RESOURCE_ID_EXAMPLE },
    "/account/agents/{id}/sync": { id: RESOURCE_ID_EXAMPLE },
    "/account/my-models/{id}": { id: RESOURCE_ID_EXAMPLE },
    "/account/my-models/{id}/update": { id: RESOURCE_ID_EXAMPLE },
    "/account/my-models/{id}/fallback-candidates": { id: RESOURCE_ID_EXAMPLE },
    "/account/my-models/{id}/test": { id: RESOURCE_ID_EXAMPLE },
    "/account/my-models/{id}/health": { id: RESOURCE_ID_EXAMPLE },
    "/v1/models/{model}": { model: "openai/gpt-5.4-nano" },
};

/**
 * Per-path query parameter visibility filter. The /image and /video routes
 * share a query schema, but each endpoint only actually honours a subset of
 * fields — the others would mislead readers if shown in the parameter table
 * or in the curl example. Listed by exact path; values are the parameter
 * names to suppress.
 */
const PATH_PARAM_BLOCKLIST: Record<string, Set<string>> = {
    "/image/{prompt}": new Set(["duration", "aspectRatio", "audio"]),
    "/video/{prompt}": new Set(["quality", "transparent"]),
};

function visibleParams(path: string, params: Schema[]): Schema[] {
    const blocked = PATH_PARAM_BLOCKLIST[path];
    if (!blocked) return params;
    return params.filter((p) => !blocked.has(asStr(asObj(p).name)));
}

/**
 * Curated multipart fields for operations whose request shapes don't lend
 * themselves to schema-driven synthesis (file uploads, mixed binary+scalar
 * fields). Keyed by operationId.
 */
const CURATED_MULTIPART: Record<string, Array<[string, string]>> = {
    postV1AudioTranscriptions: [
        ["file", "@./audio.mp3"],
        ["model", "openai/whisper-large-v3"],
    ],
    postV1ImagesEdits: [
        ["image", "@./input.png"],
        ["prompt", "make the sky a vivid sunset"],
        ["model", "black-forest-labs/flux.1-kontext-pro"],
    ],
    postUpload: [["file", "@./image.png"]],
};

const HTTP_METHODS = new Set([
    "get",
    "post",
    "put",
    "delete",
    "patch",
    "options",
    "head",
    "trace",
]);

/**
 * Canonical tag order. Generation surfaces first (most-used) then supporting
 * resources. Mirrors the Scalar API reference grouping so the two docs read
 * the same. Unknown tags get appended in spec order so a new endpoint never
 * silently disappears — they show up at the end until added here.
 */
const TAG_ORDER = [
    "Text",
    "Image",
    "Video",
    "Audio",
    "Realtime",
    "Embeddings",
    "Models",
    "Community Models",
    "Community Agents",
    "Media Storage",
    "Sandboxes API",
    "Account",
];

export async function fetchOpenApiSpec(url: string): Promise<Spec> {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`OpenAPI schema fetch failed: HTTP ${response.status}`);
    }
    const spec = (await response.json()) as Spec;
    const sources = asObj(spec?.["x-schema-sources"]);
    const missing = ["gen", "enter", "media"].filter(
        (source) => sources[source] !== true,
    );
    if (missing.length > 0) {
        throw new Error(
            `OpenAPI schema is incomplete; missing public operations or completeness metadata from: ${missing.join(", ")}`,
        );
    }
    return spec;
}

/** Group operations by tag, then re-key the map to follow TAG_ORDER. */
function groupByTag(
    spec: Spec,
): Map<string, { method: string; path: string; op: Operation }[]> {
    const groups = new Map<
        string,
        { method: string; path: string; op: Operation }[]
    >();
    for (const [path, methods] of Object.entries(asObj(spec.paths))) {
        for (const [method, rawOp] of Object.entries(asObj(methods))) {
            if (!HTTP_METHODS.has(method.toLowerCase())) continue;
            const op = asObj(rawOp);
            const tags = asArr(op.tags) as string[];
            const tag = tags[0] || "Other";
            let bucket = groups.get(tag);
            if (!bucket) {
                bucket = [];
                groups.set(tag, bucket);
            }
            bucket.push({ method, path, op });
        }
    }

    const ordered = new Map<
        string,
        { method: string; path: string; op: Operation }[]
    >();
    for (const tag of TAG_ORDER) {
        const bucket = groups.get(tag);
        if (bucket) {
            ordered.set(tag, bucket);
            groups.delete(tag);
        }
    }
    for (const [tag, bucket] of groups) {
        console.warn(
            `⚠️  Tag "${tag}" not in TAG_ORDER — appended at end. Add it to TAG_ORDER in generate-apidocs.ts.`,
        );
        ordered.set(tag, bucket);
    }
    return ordered;
}

// ────────────────────────────────────────────────────────────────────────────
// Main
// ────────────────────────────────────────────────────────────────────────────

async function main() {
    console.log(`Fetching OpenAPI spec from ${OPENAPI_URL}...`);
    const spec = await fetchOpenApiSpec(OPENAPI_URL);
    simplifyModelEnums(spec);

    const byTag = groupByTag(spec);
    const recipes = loadRecipes();

    console.log("Rendering markdown...");
    const sections = [
        renderHeader(spec),
        renderGettingStarted(),
        renderTableOfContents(spec, byTag, recipes.headings),
        recipes.content,
        renderEndpoints(spec, byTag),
        renderErrorResponses(),
        renderSchemas(spec),
    ];
    let markdown = sections.filter(Boolean).join("\n\n");
    // Collapse 3+ blank lines to 2
    markdown = markdown.replace(/\n{3,}/g, "\n\n");
    markdown = `${markdown.trimEnd()}\n`;

    writeFileSync(OUTPUT_PATH, markdown);
    console.log(`✅ Saved to ${OUTPUT_PATH}`);
    console.log(
        `   ${markdown.length} bytes, ${markdown.split("\n").length} lines`,
    );
}

if (import.meta.main) {
    main().catch((err) => {
        console.error("❌ Error:", err.message);
        process.exit(1);
    });
}
