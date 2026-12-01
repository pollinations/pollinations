import { z } from "zod";

const BASE = 36;
const TMIN = 1;
const TMAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 0x80;
const DELIMITER = "-";
const MAX_INT = 0x7fffffff;
const ACE_PREFIX = "xn--";

const ASCII_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PUNYCODE_BODY_RE = /^[a-z0-9-]+$/;

const INVISIBLE_CODE_POINTS = new Set([
    0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x17b4, 0x17b5, 0x180e, 0x200b,
    0x200c, 0x200d, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e,
    0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x2065, 0x2066, 0x2067, 0x2068,
    0x2069, 0xfeff, 0xffa0,
]);

function isAsciiOnly(str) {
    for (let i = 0; i < str.length; i++) {
        if (str.charCodeAt(i) >= 0x80) return false;
    }
    return true;
}

function hasInvisibleChar(str) {
    for (const ch of str) {
        if (INVISIBLE_CODE_POINTS.has(ch.codePointAt(0))) return true;
    }
    return false;
}

const CYRILLIC_LOOKALIKES = new Set([
    "\u0430", // а
    "\u0441", // с
    "\u0501", // ԁ
    "\u0435", // е
    "\u0454", // є
    "\u04BB", // һ
    "\u0456", // і
    "\u0457", // ї
    "\u0458", // ј
    "\u043A", // к
    "\u04CF", // ӏ
    "\u043C", // м
    "\u043E", // о
    "\u0440", // р
    "\u051B", // ԛ
    "\u0455", // ѕ
    "\u0442", // т
    "\u0443", // у
    "\u0475", // ѵ
    "\u051D", // ԝ
    "\u0445", // х
    "\u0437", // з
]);

const GREEK_LOOKALIKES = new Set([
    "\u03B1", // α
    "\u03B2", // β
    "\u03B5", // ε
    "\u03B9", // ι
    "\u03BA", // κ
    "\u03BD", // ν
    "\u03BF", // ο
    "\u03C1", // ρ
    "\u03C2", // ς
    "\u03C4", // τ
    "\u03C5", // υ
    "\u03C7", // χ
]);

const SCRIPT_CHECKS = [
    ["Latin", /\p{Script=Latin}/u],
    ["Cyrillic", /\p{Script=Cyrillic}/u],
    ["Greek", /\p{Script=Greek}/u],
    ["Han", /\p{Script=Han}/u],
    ["Hiragana", /\p{Script=Hiragana}/u],
    ["Katakana", /\p{Script=Katakana}/u],
    ["Arabic", /\p{Script=Arabic}/u],
    ["Hebrew", /\p{Script=Hebrew}/u],
    ["Devanagari", /\p{Script=Devanagari}/u],
];

const CONFUSABLE_SCRIPTS = new Set(["Latin", "Cyrillic", "Greek"]);

const SUSPICIOUS_WARNINGS = new Set([
    "mixed_confusable_scripts",
    "zero_width_or_invisible",
    "lookalike_cyrillic_or_greek",
]);

function adapt(delta, numPoints, firstTime) {
    let d = firstTime ? Math.floor(delta / DAMP) : delta >> 1;
    d += Math.floor(d / numPoints);
    let k = 0;
    while (d > ((BASE - TMIN) * TMAX) >> 1) {
        d = Math.floor(d / (BASE - TMIN));
        k += BASE;
    }
    return k + Math.floor(((BASE - TMIN + 1) * d) / (d + SKEW));
}

function encodeDigit(digit) {
    return String.fromCharCode(digit + 22 + 75 * (digit < 26 ? 1 : 0));
}

function decodeDigit(codePoint) {
    if (codePoint >= 0x30 && codePoint <= 0x39) return codePoint - 0x30 + 26;
    if (codePoint >= 0x41 && codePoint <= 0x5a) return codePoint - 0x41;
    if (codePoint >= 0x61 && codePoint <= 0x7a) return codePoint - 0x61;
    throw new Error("Invalid Punycode: illegal digit");
}

export function punycodeEncode(input) {
    const codePoints = Array.from(input, (ch) => ch.codePointAt(0));
    const output = [];

    for (const cp of codePoints) {
        if (cp < 0x80) output.push(String.fromCharCode(cp));
    }

    const basicLength = output.length;
    let handled = basicLength;
    if (basicLength > 0) output.push(DELIMITER);

    let n = INITIAL_N;
    let delta = 0;
    let bias = INITIAL_BIAS;

    while (handled < codePoints.length) {
        let m = MAX_INT;
        for (const cp of codePoints) {
            if (cp >= n && cp < m) m = cp;
        }
        if (m - n > Math.floor((MAX_INT - delta) / (handled + 1))) {
            throw new Error("Punycode overflow");
        }
        delta += (m - n) * (handled + 1);
        n = m;

        for (const cp of codePoints) {
            if (cp < n) {
                delta += 1;
                if (delta > MAX_INT) throw new Error("Punycode overflow");
            } else if (cp === n) {
                let q = delta;
                for (let k = BASE; ; k += BASE) {
                    const t =
                        k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
                    if (q < t) break;
                    const qMinusT = q - t;
                    const baseMinusT = BASE - t;
                    output.push(encodeDigit(t + (qMinusT % baseMinusT)));
                    q = Math.floor(qMinusT / baseMinusT);
                }
                output.push(encodeDigit(q));
                bias = adapt(delta, handled + 1, handled === basicLength);
                delta = 0;
                handled += 1;
            }
        }
        delta += 1;
        n += 1;
    }

    return output.join("");
}

export function punycodeDecode(input) {
    if (typeof input !== "string" || input.length === 0) {
        throw new Error("Invalid Punycode: empty payload");
    }

    const output = [];
    let basic = input.lastIndexOf(DELIMITER);
    if (basic < 0) basic = 0;

    for (let j = 0; j < basic; j++) {
        const cp = input.charCodeAt(j);
        if (cp >= 0x80) {
            throw new Error("Invalid Punycode: non-ASCII basic character");
        }
        output.push(cp);
    }

    let n = INITIAL_N;
    let i = 0;
    let bias = INITIAL_BIAS;
    let index = basic > 0 ? basic + 1 : 0;

    if (index >= input.length) {
        throw new Error("Invalid Punycode: missing extended code points");
    }

    while (index < input.length) {
        const oldi = i;
        let w = 1;
        for (let k = BASE; ; k += BASE) {
            if (index >= input.length) {
                throw new Error("Invalid Punycode: unexpected end of input");
            }
            const digit = decodeDigit(input.charCodeAt(index++));
            if (digit > Math.floor((MAX_INT - i) / w)) {
                throw new Error("Invalid Punycode: overflow");
            }
            i += digit * w;
            const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
            if (digit < t) break;
            if (w > Math.floor(MAX_INT / (BASE - t))) {
                throw new Error("Invalid Punycode: overflow");
            }
            w *= BASE - t;
        }
        const outLen = output.length + 1;
        bias = adapt(i - oldi, outLen, oldi === 0);
        if (Math.floor(i / outLen) > MAX_INT - n) {
            throw new Error("Invalid Punycode: overflow");
        }
        n += Math.floor(i / outLen);
        i %= outLen;
        if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) {
            throw new Error("Invalid Punycode: invalid Unicode scalar value");
        }
        output.splice(i++, 0, n);
    }

    return String.fromCodePoint(...output);
}

function validateUnicodeLabel(label) {
    if (label.length === 0) {
        throw new Error("Invalid domain: empty label");
    }
    if (label.startsWith("-") || label.endsWith("-")) {
        throw new Error("Invalid domain: label cannot start or end with '-'");
    }
    for (const ch of label) {
        const cp = ch.codePointAt(0);
        if (cp < 0x80 && !/[a-z0-9-]/.test(ch)) {
            throw new Error(
                `Invalid domain: disallowed ASCII character '${ch}' in label`,
            );
        }
    }
}

function detectScripts(label) {
    const scripts = new Set();
    for (const ch of label) {
        let matched = false;
        for (const [name, regex] of SCRIPT_CHECKS) {
            if (regex.test(ch)) {
                scripts.add(name);
                matched = true;
                break;
            }
        }
        if (!matched) {
            if (/[0-9-]/.test(ch) || /\p{Script=Common}/u.test(ch)) {
                scripts.add("Common");
            } else if (!/\p{Script=Inherited}/u.test(ch)) {
                scripts.add("Other");
            }
        }
    }
    return Array.from(scripts).sort();
}

function isPureLookalike(label, scripts) {
    const nonCommon = scripts.filter((s) => s !== "Common");
    if (nonCommon.length !== 1) return false;
    const script = nonCommon[0];
    if (script !== "Cyrillic" && script !== "Greek") return false;

    const lookalikes =
        script === "Cyrillic" ? CYRILLIC_LOOKALIKES : GREEK_LOOKALIKES;
    let sawScriptChar = false;

    for (const ch of label) {
        if (/[0-9-]/.test(ch)) continue;
        if (!lookalikes.has(ch)) return false;
        sawScriptChar = true;
    }
    return sawScriptChar;
}

export function inspectIdn(domain) {
    const trimmed = domain.trim();
    if (trimmed.length === 0 || trimmed.length > 255) {
        throw new Error("Invalid domain: must be 1 to 255 characters");
    }

    const withoutTrailingDot = trimmed.endsWith(".")
        ? trimmed.slice(0, -1)
        : trimmed;
    if (withoutTrailingDot.length === 0) {
        throw new Error("Invalid domain: empty domain name");
    }

    const rawLabels = withoutTrailingDot.split(".");
    const labels = [];
    const warnings = new Set();

    for (const rawLabel of rawLabels) {
        if (rawLabel.length === 0) {
            throw new Error("Invalid domain: empty label");
        }

        const lowered = rawLabel.toLowerCase();
        const isAscii = isAsciiOnly(lowered);
        let asciiLabel;
        let unicodeLabel;
        let isPunycode = false;

        if (isAscii) {
            if (lowered.length > 63) {
                throw new Error(
                    "Invalid domain: ASCII label exceeds 63 characters",
                );
            }
            if (lowered.startsWith(ACE_PREFIX)) {
                const payload = lowered.slice(ACE_PREFIX.length);
                if (
                    payload.length === 0 ||
                    !PUNYCODE_BODY_RE.test(payload) ||
                    lowered.endsWith("-")
                ) {
                    throw new Error(`Invalid Punycode label: '${rawLabel}'`);
                }
                const decoded = punycodeDecode(payload);
                if (isAsciiOnly(decoded)) {
                    throw new Error(
                        `Invalid Punycode label: '${rawLabel}' decodes to pure ASCII`,
                    );
                }
                validateUnicodeLabel(decoded);
                if (
                    decoded !== decoded.toLowerCase() ||
                    punycodeEncode(decoded) !== payload
                ) {
                    throw new Error(
                        `Invalid Punycode label: '${rawLabel}' is non-canonical`,
                    );
                }
                asciiLabel = lowered;
                unicodeLabel = decoded;
                isPunycode = true;
            } else {
                if (!ASCII_LABEL_RE.test(lowered)) {
                    throw new Error(`Invalid ASCII label: '${rawLabel}'`);
                }
                asciiLabel = lowered;
                unicodeLabel = lowered;
            }
        } else {
            const normalized = lowered.normalize("NFC");
            validateUnicodeLabel(normalized);
            const encoded = `${ACE_PREFIX}${punycodeEncode(normalized)}`;
            if (encoded.length > 63) {
                throw new Error(
                    "Invalid domain: encoded Punycode label exceeds 63 characters",
                );
            }
            asciiLabel = encoded;
            unicodeLabel = normalized;
            isPunycode = true;
        }

        const scripts = detectScripts(unicodeLabel);

        if (isPunycode) {
            warnings.add("non_ascii_punycode");
        }
        if (hasInvisibleChar(unicodeLabel)) {
            warnings.add("zero_width_or_invisible");
        }
        const confusableCount = scripts.filter((s) =>
            CONFUSABLE_SCRIPTS.has(s),
        ).length;
        if (confusableCount >= 2) {
            warnings.add("mixed_confusable_scripts");
        }
        if (isPureLookalike(unicodeLabel, scripts)) {
            warnings.add("lookalike_cyrillic_or_greek");
        }

        labels.push({
            input: rawLabel,
            ascii: asciiLabel,
            unicode: unicodeLabel,
            isPunycode,
            scripts,
        });
    }

    const ascii = labels.map((l) => l.ascii).join(".");
    if (ascii.length > 253) {
        throw new Error("Invalid domain: ASCII domain exceeds 253 characters");
    }
    const unicode = labels.map((l) => l.unicode).join(".");
    const isIdn = labels.some((l) => l.isPunycode);
    const warningList = Array.from(warnings);
    const suspicious = warningList.some((w) => SUSPICIOUS_WARNINGS.has(w));

    return {
        input: domain,
        ascii,
        unicode,
        isIdn,
        labels,
        warnings: warningList,
        suspicious,
    };
}

export const idnTools = [
    [
        "inspect_idn",
        "Inspect an Internationalized Domain Name (IDN). Converts between Unicode (U-label) and RFC 3492 Punycode (A-label), detects Unicode scripts per label, and flags potential homograph/spoofing indicators. Runs locally with zero network calls.",
        {
            domain: z
                .string()
                .trim()
                .min(1)
                .max(255)
                .describe("Domain name in Unicode or Punycode (xn--) format"),
        },
        ({ domain }) => inspectIdn(domain),
    ],
];
