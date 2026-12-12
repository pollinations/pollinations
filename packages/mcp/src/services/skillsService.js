import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import {
    buildUrl,
    fetchJsonWithAuth,
    fetchWithAuth,
} from "../utils/coreUtils.js";

const INDEX_PATH = "/.well-known/agent-skills/index.json";
const SKILLS_PATH = "/.well-known/agent-skills/";
const SKILL_FILE = "SKILL.md";
const BASE_URI = "skill://";

// The published Agent Skills index lists every skill Pollinations serves. This
// source republishes them through the MCP Skills extension (SEP-2640): each
// SKILL.md becomes a `skill://<name>/SKILL.md` resource that a host can list,
// read and verify against the entry's digest and frontmatter.

function skillNameFromUri(uri) {
    let parsed;
    try {
        parsed = new URL(uri);
    } catch {
        return null;
    }
    if (parsed.protocol !== "skill:") return null;
    if (parsed.pathname !== `/${SKILL_FILE}`) return null;
    return parsed.host || null;
}

async function fetchIndex(context) {
    const index = await fetchJsonWithAuth(buildUrl(INDEX_PATH), {}, context);
    return Array.isArray(index?.skills) ? index.skills : [];
}

async function fetchSkillFile(name, context) {
    const response = await fetchWithAuth(
        buildUrl(`${SKILLS_PATH}${name}/${SKILL_FILE}`),
        {},
        context,
    );
    if (response.status === 404) return null;
    if (!response.ok) {
        throw new Error(
            `Failed to fetch the skill "${name}": ${response.status}`,
        );
    }
    return new Uint8Array(await response.arrayBuffer());
}

async function buildEntry(name, context) {
    const bytes = await fetchSkillFile(name, context);
    if (!bytes) return null;
    try {
        return await skillEntry(
            name,
            { [SKILL_FILE]: bytes },
            { baseUri: BASE_URI },
        );
    } catch (error) {
        // One malformed published skill must not break the whole catalog.
        console.warn(`Skipping skill "${name}": ${error.message}`);
        return null;
    }
}

export function createSkillSource() {
    return {
        async list(_params, context) {
            const names = await fetchIndex(context);
            const skills = await Promise.all(
                names.map((skill) => buildEntry(skill.name, context)),
            );
            return { skills: skills.filter(Boolean) };
        },

        async get(uri, context) {
            const name = skillNameFromUri(uri);
            if (!name) return undefined;
            return (await buildEntry(name, context)) ?? undefined;
        },

        async read(uri, context) {
            const name = skillNameFromUri(uri);
            if (!name) return undefined;
            const bytes = await fetchSkillFile(name, context);
            if (!bytes) return undefined;
            return { bytes, mimeType: "text/markdown" };
        },

        async listResources(context) {
            const skills = await fetchIndex(context);
            return skills.map((skill) => ({
                uri: `${BASE_URI}${skill.name}/${SKILL_FILE}`,
                name: skill.name,
                title: skill.name,
                description: skill.description,
                mimeType: "text/markdown",
            }));
        },
    };
}
