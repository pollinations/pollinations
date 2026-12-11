import {
    SkillsExtension,
    skillEntry,
} from "@modelcontextprotocol/server/ext/skills";
import { buildUrl, fetchJsonWithAuth } from "../utils/coreUtils.js";

const indexPath = "/.well-known/agent-skills";
const skillUriPattern = /^skill:\/\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md$/;

async function read(uri) {
    const name = skillUriPattern.exec(uri)?.[1];
    if (!name) return undefined;
    const response = await fetch(buildUrl(`${indexPath}/${name}/SKILL.md`));
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`Skill fetch failed: ${response.status}`);
    return { text: await response.text(), mimeType: "text/markdown" };
}

async function get(uri) {
    const file = await read(uri);
    if (file) {
        const name = skillUriPattern.exec(uri)[1];
        return skillEntry(name, { "SKILL.md": file.text });
    }
}

export const publishedSkills = new SkillsExtension({
    source: {
        async list() {
            const { skills } = await fetchJsonWithAuth(
                buildUrl(`${indexPath}/index.json`),
            );
            const entries = await Promise.all(
                skills.map(({ name }) => get(`skill://${name}/SKILL.md`)),
            );
            return { skills: entries.filter(Boolean) };
        },
        get,
        read,
    },
});
