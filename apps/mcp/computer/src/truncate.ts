export const MAX_OUTPUT_BYTES = 64 * 1024;
const MARKER = "\n[output truncated]";

// Keep the whole output, marker included, within the byte limit and never
// split a surrogate pair.
export function truncate(text: string): string {
    if (new TextEncoder().encode(text).byteLength <= MAX_OUTPUT_BYTES)
        return text;
    const budget =
        MAX_OUTPUT_BYTES - new TextEncoder().encode(MARKER).byteLength;
    let used = 0;
    let end = 0;
    for (const character of text) {
        const codePoint = character.codePointAt(0) ?? 0;
        const size =
            codePoint <= 0x7f
                ? 1
                : codePoint <= 0x7ff
                  ? 2
                  : codePoint <= 0xffff
                    ? 3
                    : 4;
        if (used + size > budget) break;
        used += size;
        end += character.length;
    }
    return `${text.slice(0, end)}${MARKER}`;
}
