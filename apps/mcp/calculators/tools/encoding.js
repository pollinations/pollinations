import { z } from "zod";

const HTML_ESCAPE = {
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
};

// Named entities that show up in scraped text again and again (from #21035). The full
// HTML5 table has 2000+ entries; a name not listed here stays as written, never guessed.
const NAMED_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: "\u00a0",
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

// HTML's numeric character reference recovery maps legacy C1 codes to
// Windows-1252 punctuation. Unmapped codes retain their Unicode values.
const HTML_C1_NUMERIC_REFERENCES = [
    0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030,
    0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c,
    0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d,
    0x17e, 0x178,
];

// Decimal digits only after &#, hex digits only after &#x, and the semicolon is required,
// so a malformed reference such as &#1a; or a bare &amp in a URL stays as written. Code
// points out of range or in the surrogate block stay as written too.
function decodeHtml(text) {
    return text.replace(
        /&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]*));/g,
        (whole, decimal, hex, name) => {
            if (name !== undefined)
                return Object.hasOwn(NAMED_ENTITIES, name)
                    ? NAMED_ENTITIES[name]
                    : whole;
            const code = Number.parseInt(decimal ?? hex, decimal ? 10 : 16);
            return code === 0 ||
                code > 0x10ffff ||
                (code >= 0xd800 && code <= 0xdfff)
                ? whole
                : String.fromCodePoint(
                      HTML_C1_NUMERIC_REFERENCES[code - 0x80] ?? code,
                  );
        },
    );
}

function toBase64(text, urlSafe) {
    const bytes = new TextEncoder().encode(text);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    const b64 = btoa(binary);
    return urlSafe
        ? b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
        : b64;
}

function fromBase64(input, urlSafe) {
    // Line-wrapped MIME and PEM bodies carry newlines and spaces between the groups.
    let b64 = input.replace(/\s+/g, "");
    if (urlSafe) {
        b64 = b64.replace(/-/g, "+").replace(/_/g, "/");
    }
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
        throw new Error("Invalid base64 input");
    }
    // Accept unpadded input, but do not silently repair explicit bad padding.
    const padded = b64.includes("=")
        ? b64
        : b64.padEnd(Math.ceil(b64.length / 4) * 4, "=");
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    try {
        return {
            output: new TextDecoder("utf-8", {
                fatal: true,
                // A leading byte order mark is part of the data, not a hint to drop.
                ignoreBOM: true,
            }).decode(bytes),
        };
    } catch {
        return {
            output: Array.from(bytes, (byte) =>
                byte.toString(16).padStart(2, "0"),
            ).join(""),
            note: "The decoded bytes are not UTF-8 text, so output is their hex.",
        };
    }
}

export const encodingTools = [
    [
        "transform_encoding",
        "Encode or decode text locally using base64, base64url, url (percent-encoding), or html entities. Base64 decoding ignores whitespace and returns hex, with a note, when the bytes are not UTF-8. HTML decoding handles numeric references and common named entities; unknown or malformed ones stay as written.",
        {
            text: z
                .string()
                .max(100000)
                .describe("Input text to encode or decode"),
            format: z
                .enum(["base64", "base64url", "url", "html"])
                .describe("Encoding format"),
            direction: z
                .enum(["encode", "decode"])
                .describe("Whether to encode or decode"),
        },
        ({ text, format, direction }) => {
            let output;
            let note;
            if (format === "base64" || format === "base64url") {
                const urlSafe = format === "base64url";
                if (direction === "encode") output = toBase64(text, urlSafe);
                else ({ output, note } = fromBase64(text, urlSafe));
            } else if (format === "url") {
                output =
                    direction === "encode"
                        ? encodeURIComponent(text)
                        : decodeURIComponent(text);
            } else {
                output =
                    direction === "encode"
                        ? text.replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch])
                        : decodeHtml(text);
            }

            return {
                format,
                direction,
                output,
                length: output.length,
                ...(note && { note }),
            };
        },
    ],
];
