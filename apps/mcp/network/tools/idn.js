import { domainToASCII, domainToUnicode } from "node:url";
import { z } from "zod";

const SCRIPTS = [
    "Latin",
    "Cyrillic",
    "Greek",
    "Armenian",
    "Hebrew",
    "Arabic",
].map((name) => [name, new RegExp(`\\p{Script=${name}}`, "u")]);
// Letters from Cyrillic, Greek and other scripts that look like Latin letters.
const LOOKALIKES =
    /[\u0430\u0441\u0501\u0435\u0454\u04bb\u04cf\u0456\u0458\u043e\u0440\u0455\u0443\u0445\u03b1\u03b9\u03bd\u03bf\u03c1\u03c5\u03c7\u0585]/u;
const INVISIBLE = /­|͏|؜|᠎|[​-‏‪-‮⁠-⁤]|﻿/u;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function inspectIdn(domain) {
    const input = domain.trim().replace(/\.$/, "");
    const ascii = domainToASCII(input);
    const unicode = domainToUnicode(input);
    const labels = ascii ? ascii.split(".") : [];
    if (
        !ascii ||
        /[\s/:@?#]/u.test(input) ||
        ascii.length > 253 ||
        !labels.every((label) => LABEL.test(label)) ||
        labels.some(
            (label, i) =>
                label.startsWith("xn--") &&
                unicode.split(".")[i]?.startsWith("xn--"),
        )
    )
        throw new Error("Invalid domain name");

    const warnings = new Set();
    if (INVISIBLE.test(input)) warnings.add("invisible_characters");
    // Fullwidth letters, circled letters and other compatibility forms fold to ASCII.
    if (input.normalize("NFKC").toLowerCase() !== input.toLowerCase())
        warnings.add("compatibility_characters");
    const details = unicode.split(".").map((label, i) => {
        const scripts = SCRIPTS.filter(([, re]) => re.test(label)).map(
            ([name]) => name,
        );
        if (scripts.length > 1) warnings.add("mixed_scripts");
        else if (
            !scripts.includes("Latin") &&
            /\p{L}/u.test(label) &&
            [...label].every((c) => !/\p{L}/u.test(c) || LOOKALIKES.test(c))
        )
            warnings.add("latin_lookalikes");
        return { ascii: labels[i], unicode: label, scripts };
    });
    return {
        input: domain,
        ascii,
        unicode,
        is_idn: labels.some((label) => label.startsWith("xn--")),
        labels: details,
        warnings: [...warnings],
        suspicious: warnings.size > 0,
    };
}

export const idnTools = [
    [
        "inspect_idn",
        "Inspect a domain name for IDN and lookalike spoofing. Uses the platform's IDNA conversion to return the ASCII (Punycode) and Unicode forms, lists the scripts in each label, and flags mixed scripts, non-Latin letters that look like Latin, invisible characters and compatibility characters such as fullwidth letters. Runs locally with no network calls. A flag is a hint, not proof of spoofing.",
        {
            domain: z
                .string()
                .trim()
                .min(1)
                .max(255)
                .describe("Domain name in Unicode or Punycode (xn--) form"),
        },
        ({ domain }) => inspectIdn(domain),
    ],
];
