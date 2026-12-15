// The first anchor is the shareable URL. Extra anchors keep merged questions reachable.
export function parseHeading(heading: string) {
    const pinned = heading.match(/^(.*?)\s*\{#([\w-]+(?: #[\w-]+)*)\}$/);
    if (pinned) return { question: pinned[1], anchors: pinned[2].split(" #") };

    const slug = heading
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "");
    return { question: heading, anchors: [slug] };
}

/** Titles may change. The first ID and all historical aliases stay in HELP.md. */
export function parseHelp(markdown: string) {
    return markdown
        .split(/^## /m)
        .slice(1)
        .map((topic) => {
            const [heading, ...entries] = topic.split(/^### /m);
            const {
                question: title,
                anchors: [id],
            } = parseHeading(heading.trim());
            const questions = entries.map((entry) => {
                const [label, ...lines] = entry.split("\n");
                const body = lines.join("\n").trim();
                const keywords = body.match(/^<!-- search: (.+?) -->/);
                return {
                    ...parseHeading(label.trim()),
                    aliases: keywords ? keywords[1].split(", ") : [],
                    answer: body.slice(keywords?.[0].length ?? 0).trim(),
                    sectionId: id,
                    topic: title,
                };
            });
            return { id, title, questions };
        });
}
