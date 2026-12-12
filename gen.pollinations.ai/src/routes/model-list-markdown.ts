import type { ModelInfo } from "@shared/registry/model-info.ts";

// `/models` answers with ~475 KB of JSON: every alias, tag, brand icon and
// pricing variant of every model. An agent that only needs to pick a model
// pays for all of it in context. This renders the same list as one line per
// model, grouped by category, for callers that send `Accept: text/markdown`.

function cell(value: string): string {
    // Keep the table intact: a pipe or a newline would end the cell.
    return value
        .replace(/\\/g, "\\\\")
        .replace(/\|/g, "\\|")
        .replace(/\s*\n\s*/g, " ");
}

// Pricing keys are registry unit names (`completionImageTokens`, ...) mapped to
// fixed-point strings. Join them instead of inventing columns, so no rate is
// dropped and a new unit needs no change here.
function priceCell(pricing: ModelInfo["pricing"]): string {
    const entries = Object.entries(pricing)
        .filter(([unit]) => unit !== "currency")
        .map(([unit, value]) => `${unit}=${value}`);
    return entries.length > 0 ? cell(entries.join(" ")) : "free";
}

function flagCell(info: ModelInfo): string {
    const flags: string[] = [];
    if (info.community) flags.push("community");
    if (info.paid_only) flags.push("paid-only");
    if (info.agent) flags.push("agent");
    return flags.join(", ");
}

export function modelListMarkdown(models: ModelInfo[], origin: string): string {
    const lines = [
        "# Pollinations models",
        "",
        `> ${models.length} models. Prices are in pollen (US dollars), one entry per billed unit, as the model's registry entry gives them. \`free\` means the model bills nothing.`,
        "",
        `The full JSON catalog is at ${origin}/models. Narrow it with \`?community=false\`, \`?community=true\`, or \`?reliability=all\` to keep models the reliability filter removed.`,
        "",
    ];

    if (models.length === 0) {
        lines.push("No models matched this request.", "");
        return lines.join("\n");
    }

    // The endpoint already orders by modality, so the first appearance of a
    // category is the order the JSON uses.
    const byCategory = new Map<string, ModelInfo[]>();
    for (const info of models) {
        const group = byCategory.get(info.category);
        if (group) group.push(info);
        else byCategory.set(info.category, [info]);
    }

    for (const [category, group] of byCategory) {
        lines.push(
            `## ${category} (${group.length})`,
            "",
            "| model | aliases | publisher | rpm | pricing | flags |",
            "| --- | --- | --- | --- | --- | --- |",
        );
        for (const info of group) {
            lines.push(
                `| ${cell(info.name)} | ${cell(info.aliases.join(", "))} | ${cell(info.publisher)} | ${info.per_user_rpm ?? ""} | ${priceCell(info.pricing)} | ${flagCell(info)} |`,
            );
        }
        lines.push("");
    }

    return lines.join("\n");
}
