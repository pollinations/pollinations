// `alternative` is the representation served when markdown loses.
export function acceptsMarkdown(
    accept: string,
    alternative = "text/html",
): boolean {
    // RFC 9110 §12.5.1: q is a 0..1 weight; a malformed q drops the range.
    const weights = new Map<string, number>();
    for (const range of accept.toLowerCase().split(",")) {
        const [type, ...params] = range.split(";").map((part) => part.trim());
        const q = params.find((param) => param.startsWith("q="));
        const quality = q === undefined ? 1 : Number(q.slice(2));
        if (quality >= 0 && quality <= 1) {
            weights.set(type, Math.max(weights.get(type) ?? 0, quality));
        }
    }
    // Markdown must be listed explicitly. The most specific range sets the
    // alternative's weight, so a bare `*/*` or a heavier range for it keeps
    // the alternative.
    const markdown = weights.get("text/markdown") ?? 0;
    const other =
        weights.get(alternative) ??
        weights.get(`${alternative.split("/")[0]}/*`) ??
        weights.get("*/*") ??
        0;
    return markdown > 0 && markdown >= other;
}
