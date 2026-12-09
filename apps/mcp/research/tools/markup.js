/**
 * Strip well-formed markup tags (JATS, HTML) from depositor-controlled text.
 *
 * A single left-to-right scan: each well-formed `<...>` tag becomes one
 * space, exactly like the previous `/<[^>]+>/g` replace — except that the
 * scan is linear, so hostile bodies made of unclosed `<` markers cannot
 * force the quadratic rescans the regex performed (11.6 s of CPU on a
 * 256 KiB body; the fetch cap allows 512 KiB).
 */
export function stripMarkupTags(input) {
    const s = String(input);
    let out = "";
    let i = 0;
    for (;;) {
        const open = s.indexOf("<", i);
        if (open === -1) return out + s.slice(i);
        const close = s.indexOf(">", open + 1);
        if (close === -1) return out + s.slice(i);
        if (close > open + 1) {
            out += s.slice(i, open) + " ";
            i = close + 1;
        } else {
            // "<>" matched nothing for `<[^>]+>` (needs 1+ inner chars);
            // keep it as literal text and continue after the "<".
            out += s.slice(i, open + 1);
            i = open + 1;
        }
    }
}
