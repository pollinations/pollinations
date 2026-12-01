import { z } from "zod";

const MAX_TEXT = 100000;

// Only the five characters that MUST be escaped in HTML text and attribute
// values, using the named entities every HTML parser knows.
const ESCAPES = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

// A working set of named entities: the ones that show up in scraped text
// over and over. The full HTML5 named-entity table is 2000+ entries; anything
// not listed here stays untouched rather than guessed, and numeric references
// (decimal and hex) always decode.
const NAMED = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    copy: "©",
    reg: "®",
    trade: "™",
    hellip: "…",
    mdash: "—",
    ndash: "–",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    laquo: "«",
    raquo: "»",
    bull: "•",
    middot: "·",
    deg: "°",
    plusmn: "±",
    times: "×",
    divide: "÷",
    frac12: "½",
    frac14: "¼",
    frac34: "¾",
    sup2: "²",
    sup3: "³",
    micro: "µ",
    para: "¶",
    sect: "§",
    dagger: "†",
    euro: "€",
    pound: "£",
    yen: "¥",
    cent: "¢",
    larr: "←",
    rarr: "→",
    uarr: "↑",
    darr: "↓",
    harr: "↔",
};

function escapeText(text) {
    // One pass over the raw text, longest-safe: replace only the five
    // special characters; everything else (including existing entities and
    // non-ASCII text) passes through byte for byte.
    return text.replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

function decodeNumeric(body, isHex) {
    const code = parseInt(body, isHex ? 16 : 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return null;
    try {
        // Surrogates and other lone code points would corrupt the output.
        if (code >= 0xd800 && code <= 0xdfff) return null;
        return String.fromCodePoint(code);
    } catch {
        return null;
    }
}

function unescapeText(text) {
    // The semicolon is required: without it, ordinary text like a URL query
    // 'a=1&amp=b2' would silently decode.
    return text.replace(
        /&(#[xX]?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g,
        (whole, body) => {
            if (body.startsWith("#")) {
                const isHex = body[1] === "x" || body[1] === "X";
                const decoded = decodeNumeric(body.slice(isHex ? 2 : 1), isHex);
                return decoded ?? whole;
            }
            if (body in NAMED) return NAMED[body];
            // Unknown named entity: keep it verbatim, never guess.
            return whole;
        },
    );
}

export const escapeTools = [
    [
        "escape_html",
        "Escape the five characters that are special in HTML text and attribute values (&, <, >, \", ') so arbitrary text can be embedded in an HTML page without breaking its markup or opening an injection hole. & becomes &amp;, < becomes &lt;, > becomes &gt;, \" becomes &quot; and ' becomes &#39;. Everything else passes through unchanged, including text that is already escaped: escaping twice is visible, not hidden, so you can always tell. Use the reverse tool unescape_html to get the original text back.",
        {
            text: z
                .string()
                .max(MAX_TEXT)
                .describe(
                    "Text to make safe for embedding in HTML, for example '<b>Tom & Jerry</b>'.",
                ),
        },
        ({ text }) => ({ escaped: escapeText(text) }),
    ],
    [
        "unescape_html",
        "Decode HTML entities back to plain text: numeric references in decimal (&#39;) and hex (&#x27;), plus a working set of named entities like &amp; &lt; &gt; &quot; &apos; &nbsp; &copy; &mdash; &hellip; &euro; and arrows. An unknown or malformed entity is left verbatim instead of guessed, and invalid numeric code points (out of range, lone surrogates) are left as written too, so the output never loses information silently. Use it on scraped HTML, feed titles or any text where entities got in the way; the reverse tool escape_html re-escapes the five markup-significant characters.",
        {
            text: z
                .string()
                .max(MAX_TEXT)
                .describe(
                    "Text containing HTML entities, for example 'Tom &amp; Jerry &#8212; caf&#xe9;'.",
                ),
        },
        ({ text }) => {
            const decoded = unescapeText(text);
            return { decoded, changed: decoded !== text };
        },
    ],
];
