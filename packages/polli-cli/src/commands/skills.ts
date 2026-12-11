import { Command } from "commander";
import { gen } from "../lib/api.js";
import { POLLI_CLIENT } from "../lib/client.js";
import { BASE_URL } from "../lib/config.js";
import {
    fail,
    getOutputMode,
    printInfo,
    printResult,
    printTable,
} from "../lib/output.js";

interface SkillEntry {
    name: string;
    type?: string;
    description?: string;
    url?: string;
    digest?: string;
}

interface SkillsIndex {
    $schema?: string;
    skills?: SkillEntry[];
}

const INDEX_PATH = "/.well-known/agent-skills/index.json";

// The published index uses root-relative URLs; show them as full links.
const absoluteUrl = (url: string): string =>
    url.startsWith("http") ? url : `${BASE_URL}${url}`;

const fetchSkills = async (): Promise<SkillEntry[]> => {
    try {
        const index = await gen<SkillsIndex>(INDEX_PATH);
        return index.skills ?? [];
    } catch (err) {
        return fail("Failed to fetch the Agent Skills index", err);
    }
};

const fetchSkillText = async (url: string): Promise<string> => {
    const target = absoluteUrl(url);
    const res = await fetch(target, {
        headers: { "X-Polli-Client": POLLI_CLIENT },
    });
    if (!res.ok) {
        throw new Error(`${res.status} ${res.statusText}: ${target}`);
    }
    return res.text();
};

export const skillsCommand = new Command("skills")
    .description(
        "List the Agent Skills Pollinations publishes, or print one by name",
    )
    .argument("[name]", "Skill to print; omit to list them all")
    .action(async (name: string | undefined) => {
        const skills = await fetchSkills();

        if (!name) {
            printInfo(`Agent Skills index: ${BASE_URL}${INDEX_PATH}`);
            printTable(
                skills.map((skill) => ({
                    name: skill.name,
                    description: skill.description ?? "-",
                    url: skill.url ? absoluteUrl(skill.url) : "-",
                    digest: skill.digest ?? "-",
                })),
                ["name", "url", "description"],
            );
            return;
        }

        const skill = skills.find((entry) => entry.name === name);
        const url = skill?.url;
        if (!url) {
            return fail(
                `Unknown skill "${name}". Run: polli skills to list them`,
            );
        }

        const content = await fetchSkillText(url).catch((err) =>
            fail(`Failed to fetch skill "${name}"`, err),
        );

        if (getOutputMode() === "json") {
            printResult({
                name: skill?.name ?? name,
                url: absoluteUrl(url),
                digest: skill?.digest ?? null,
                content,
            });
            return;
        }
        process.stdout.write(content);
    });
