import { z } from "zod";
import { fetchJson } from "../fetch.js";

// The SPDX License List changes a few times a year; keep one copy per isolate.
const LIST_URL = "https://spdx.org/licenses/licenses.json";
const TTL_MS = 24 * 60 * 60 * 1000;
let cached;

async function licenseList() {
    if (!cached || Date.now() - cached.at > TTL_MS)
        cached = { at: Date.now(), list: await fetchJson(LIST_URL) };
    return cached.list;
}

// A small recursive-descent parser for the SPDX expression grammar: WITH binds
// to one license, then AND, then OR. Parentheses group subexpressions. Checking
// the shape first stops malformed input such as "MIT AND" from being reported
// as a clean list containing only MIT.
function parseExpression(expression) {
    const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
    let index = 0;
    const ids = [];
    const exceptions = [];
    const peek = () => tokens[index];
    const operator = (token) =>
        token !== undefined && /^(AND|OR|WITH)$/i.test(token);
    const expected = () =>
        new Error(
            `Invalid SPDX expression: expected a license, found ${
                peek() === undefined ? "the end" : JSON.stringify(peek())
            }.`,
        );

    function primary() {
        const token = peek();
        if (token === "(") {
            index += 1;
            parseOr();
            if (peek() !== ")")
                throw new Error(
                    "Invalid SPDX expression: missing closing parenthesis.",
                );
            index += 1;
            return;
        }
        if (token === undefined || token === ")" || operator(token))
            throw expected();
        ids.push(token);
        index += 1;
        if (peek()?.toUpperCase() === "WITH") {
            index += 1;
            const exception = peek();
            if (
                exception === undefined ||
                exception === "(" ||
                exception === ")" ||
                operator(exception)
            )
                throw new Error(
                    "Invalid SPDX expression: WITH needs an exception id.",
                );
            exceptions.push(exception);
            index += 1;
        }
    }

    function parseAnd() {
        primary();
        while (peek()?.toUpperCase() === "AND") {
            index += 1;
            primary();
        }
    }

    function parseOr() {
        parseAnd();
        while (peek()?.toUpperCase() === "OR") {
            index += 1;
            parseAnd();
        }
    }

    parseOr();
    if (index !== tokens.length)
        throw new Error(
            `Invalid SPDX expression: unexpected ${JSON.stringify(tokens[index])}.`,
        );
    return { ids, exceptions };
}

export async function checkLicenses({ expression }) {
    const { ids, exceptions } = parseExpression(expression);
    const list = await licenseList();
    const byId = new Map(
        list.licenses.map((l) => [l.licenseId.toLowerCase(), l]),
    );
    const licenses = [];
    const unknown = [];
    const unique = new Map(ids.map((id) => [id.toLowerCase(), id]));
    for (const [key, id] of unique) {
        // `ID+` means "or later"; some deprecated IDs such as GPL-2.0+ are listed as-is.
        const license = byId.get(key) ?? byId.get(key.replace(/\+$/, ""));
        if (!license) {
            unknown.push(id);
            continue;
        }
        licenses.push({
            id: license.licenseId,
            name: license.name,
            osiApproved: license.isOsiApproved,
            fsfLibre: license.isFsfLibre ?? false,
            deprecated: license.isDeprecatedLicenseId,
            reference: license.reference,
            seeAlso: license.seeAlso,
        });
    }
    return {
        licenseListVersion: list.licenseListVersion,
        licenses,
        exceptions,
        unknown,
    };
}

export const spdxTools = [
    [
        "spdx_license",
        "Check license identifiers or an SPDX license expression (`MIT`, `MIT OR Apache-2.0`, `GPL-2.0-or-later WITH Classpath-exception-2.0`) against the official SPDX License List. For each license returns its canonical ID, full name, whether it is OSI-approved, FSF free/libre and deprecated, and reference links. IDs not on the list come back in `unknown`; `WITH` exceptions are listed but not checked. Not legal advice and not a compatibility analysis.",
        {
            expression: z
                .string()
                .trim()
                .min(1)
                .max(500)
                .describe(
                    "SPDX ID or expression, e.g. a package's `license` field",
                ),
        },
        checkLicenses,
    ],
];
