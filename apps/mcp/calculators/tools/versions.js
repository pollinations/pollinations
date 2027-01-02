import { z } from "zod";

// SemVer 2.0.0 precedence (https://semver.org/#spec-item-11): numeric parts
// compare as numbers, a prerelease sorts before its release, dot-separated
// prerelease identifiers compare left to right with numeric ones below
// alphanumeric ones, and build metadata is ignored.
const SEMVER =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const NUMERIC = /^\d+$/;

function compareIntegers(left, right) {
    return left < right ? -1 : left > right ? 1 : 0;
}

function compareIdentifiers(left, right) {
    const leftNumeric = NUMERIC.test(left);
    const rightNumeric = NUMERIC.test(right);
    if (leftNumeric && rightNumeric)
        // BigInt keeps identifiers above Number.MAX_SAFE_INTEGER exact.
        return compareIntegers(BigInt(left), BigInt(right));
    // Numeric identifiers always have lower precedence than alphanumeric ones.
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return left < right ? -1 : left > right ? 1 : 0;
}

function compareParsed(left, right) {
    for (const part of ["major", "minor", "patch"]) {
        const result = compareIntegers(left[part], right[part]);
        if (result !== 0) return result;
    }
    if (!left.prerelease.length && !right.prerelease.length) return 0;
    // A release has higher precedence than any of its prereleases.
    if (!left.prerelease.length) return 1;
    if (!right.prerelease.length) return -1;
    const length = Math.max(left.prerelease.length, right.prerelease.length);
    for (let i = 0; i < length; i++) {
        const a = left.prerelease[i];
        const b = right.prerelease[i];
        // A shorter prerelease list has lower precedence when it is a prefix.
        if (a === undefined) return -1;
        if (b === undefined) return 1;
        const result = compareIdentifiers(a, b);
        if (result !== 0) return result;
    }
    return 0;
}

function parse(value) {
    const match = SEMVER.exec(value);
    if (match === null) throw new Error(`Not a semantic version: ${value}`);
    return {
        major: BigInt(match[1]),
        minor: BigInt(match[2]),
        patch: BigInt(match[3]),
        prerelease: match[4] === undefined ? [] : match[4].split("."),
    };
}

const WILDCARD = /^(?:x|X|\*)$/;
const PARTIAL = /^([0-9]+|x|X|\*)(?:\.([0-9]+|x|X|\*))?(?:\.([0-9]+|x|X|\*))?$/;
const NUMERIC_ID = /^(?:0|[1-9]\d*)$/;

function bound(major, minor, patch, prerelease = []) {
    return { major, minor, patch, prerelease };
}

function parsePartial(value) {
    if (SEMVER.test(value)) {
        const parsed = parse(value);
        return { ...parsed, full: true };
    }
    const match = PARTIAL.exec(value);
    if (match === null)
        throw new Error(`Not a semantic version or range bound: ${value}`);
    const parts = match.slice(1);
    const trailing = parts.map(
        (part) => part === undefined || WILDCARD.test(part),
    );
    if (
        trailing.some(
            (wildcard, index) =>
                wildcard &&
                parts
                    .slice(index + 1)
                    .some((part) => part !== undefined && !WILDCARD.test(part)),
        )
    )
        throw new Error(
            `Wildcard must be the last specified range bound: ${value}`,
        );
    const partsNumber = parts.map((part) =>
        part === undefined || WILDCARD.test(part)
            ? null
            : NUMERIC_ID.test(part)
              ? BigInt(part)
              : (() => {
                    throw new Error(`Invalid range bound: ${value}`);
                })(),
    );
    return {
        major: partsNumber[0],
        minor: partsNumber[1],
        patch: partsNumber[2],
        prerelease: [],
        full: partsNumber.every((part) => part !== null),
    };
}

function comparator(op, version) {
    return { op, version };
}

function expandComparator(op, p) {
    const { major, minor, patch } = p;
    if (p.full) {
        if (op === "^" || op === "~") {
            // Fall through to the partial logic below so wildcard and
            // prerelease bounds share one implementation.
        } else {
            return [comparator(op === "" || op === "=" ? "=" : op, p)];
        }
    }
    if (op === "^") {
        if (major === null) return [comparator(">=", bound(0n, 0n, 0n))];
        const lower = bound(major, minor ?? 0n, patch ?? 0n, p.prerelease);
        let upper;
        if (major > 0n) upper = bound(major + 1n, 0n, 0n, ["0"]);
        else if (minor === null) upper = bound(1n, 0n, 0n, ["0"]);
        else if (minor > 0n) upper = bound(0n, minor + 1n, 0n, ["0"]);
        else if (patch === null) upper = bound(0n, 1n, 0n, ["0"]);
        else upper = bound(0n, 0n, patch + 1n, ["0"]);
        return [comparator(">=", lower), comparator("<", upper)];
    }
    if (op === "~") {
        if (major === null) return [comparator(">=", bound(0n, 0n, 0n))];
        const lower = bound(major, minor ?? 0n, patch ?? 0n, p.prerelease);
        const upper =
            minor === null
                ? bound(major + 1n, 0n, 0n, ["0"])
                : bound(major, minor + 1n, 0n, ["0"]);
        return [comparator(">=", lower), comparator("<", upper)];
    }
    if (op === "" || op === "=") {
        if (major === null) return [comparator(">=", bound(0n, 0n, 0n))];
        if (minor === null)
            return [
                comparator(">=", bound(major, 0n, 0n)),
                comparator("<", bound(major + 1n, 0n, 0n, ["0"])),
            ];
        if (patch === null)
            return [
                comparator(">=", bound(major, minor, 0n)),
                comparator("<", bound(major, minor + 1n, 0n, ["0"])),
            ];
        return [comparator("=", bound(major, minor, patch, p.prerelease))];
    }
    if (op === ">=") {
        if (major === null) return [comparator(">=", bound(0n, 0n, 0n))];
        return [
            comparator(
                ">=",
                bound(major, minor ?? 0n, patch ?? 0n, p.prerelease),
            ),
        ];
    }
    if (op === ">") {
        if (major === null) throw new Error("A wildcard cannot be used with >");
        if (minor === null)
            return [comparator(">=", bound(major + 1n, 0n, 0n))];
        if (patch === null)
            return [comparator(">=", bound(major, minor + 1n, 0n))];
        return [comparator(">", bound(major, minor, patch, p.prerelease))];
    }
    if (op === "<") {
        if (major === null) throw new Error("A wildcard cannot be used with <");
        if (minor === null)
            return [comparator("<", bound(major, 0n, 0n, ["0"]))];
        if (patch === null)
            return [comparator("<", bound(major, minor, 0n, ["0"]))];
        return [comparator("<", bound(major, minor, patch, p.prerelease))];
    }
    if (op === "<=") {
        if (major === null) return [comparator(">=", bound(0n, 0n, 0n))];
        if (minor === null)
            return [comparator("<", bound(major + 1n, 0n, 0n, ["0"]))];
        if (patch === null)
            return [comparator("<", bound(major, minor + 1n, 0n, ["0"]))];
        return [comparator("<=", bound(major, minor, patch, p.prerelease))];
    }
    throw new Error(`Unsupported range operator: ${op}`);
}

function parseToken(token) {
    const match = /^(>=|<=|>|<|=|\^|~)?(.*)$/.exec(token);
    const op = match[1] ?? "";
    const raw = match[2];
    if (raw.length === 0)
        throw new Error(`Incomplete range comparator: ${token}`);
    return expandComparator(op, parsePartial(raw));
}

function parseSet(value) {
    const hyphen = value.split(/\s+-\s+/);
    if (hyphen.length > 2) throw new Error(`Ambiguous hyphen range: ${value}`);
    if (hyphen.length === 2) {
        if (/\s/.test(hyphen[0].trim()) || /\s/.test(hyphen[1].trim()))
            throw new Error(
                `Hyphen range endpoints must be single bounds: ${value}`,
            );
        const low = parsePartial(hyphen[0].trim());
        const high = parsePartial(hyphen[1].trim());
        const result = [];
        if (low.major !== null)
            result.push(
                comparator(
                    ">=",
                    bound(
                        low.major,
                        low.minor ?? 0n,
                        low.patch ?? 0n,
                        low.prerelease,
                    ),
                ),
            );
        if (high.major !== null) {
            if (high.full) result.push(comparator("<=", high));
            else if (high.minor === null)
                result.push(
                    comparator("<", bound(high.major + 1n, 0n, 0n, ["0"])),
                );
            else
                result.push(
                    comparator(
                        "<",
                        bound(high.major, high.minor + 1n, 0n, ["0"]),
                    ),
                );
        }
        if (result.length === 0)
            throw new Error(`Hyphen range has no bounds: ${value}`);
        return result;
    }
    const tokens = value.split(/\s+/);
    if (tokens.length > 32)
        throw new Error("Range has too many comparators (max 32)");
    return tokens.flatMap(parseToken);
}

function parseRange(value) {
    if (value.length > 200)
        throw new Error("Range is too long (max 200 characters)");
    const sets = value.split("||").map((set) => set.trim());
    if (sets.length > 16) throw new Error("Range has too many || branches");
    if (sets.some((set) => set.length === 0))
        throw new Error("Range has an empty || branch");
    return sets.map(parseSet);
}

function compareOp(value, { op, version: target }) {
    const result = compareParsed(value, target);
    if (op === "=") return result === 0;
    if (op === ">") return result > 0;
    if (op === ">=") return result >= 0;
    if (op === "<") return result < 0;
    if (op === "<=") return result <= 0;
    throw new Error(`Unsupported comparison: ${op}`);
}

function matchesSet(value, comparators) {
    if (!comparators.every((entry) => compareOp(value, entry))) return false;
    if (value.prerelease.length === 0) return true;
    // SemVer prerelease rule: a prerelease only matches when a comparator in
    // the same AND-set names a prerelease of the same major.minor.patch.
    return comparators.some(
        (entry) =>
            entry.version.prerelease.length > 0 &&
            entry.version.major === value.major &&
            entry.version.minor === value.minor &&
            entry.version.patch === value.patch,
    );
}

const version = z
    .string()
    .min(5)
    .max(100)
    .describe(
        "Semantic version, for example 1.2.3, 2.0.0-rc.1, or 1.0.0+build.5",
    );

export const versionTools = [
    [
        "compare_versions",
        "Order semantic versions by SemVer precedence, locally: 1.10.0 sorts above 1.9.0, a prerelease such as 1.0.0-rc.1 sorts before 1.0.0, and build metadata is ignored for ordering but kept in the returned strings. Returns the ordered list with the newest and oldest named, and rejects anything that is not a semantic version. No network or model calls.",
        {
            versions: z
                .array(version)
                .min(2)
                .max(20)
                .describe("Versions to order, oldest first in the result"),
        },
        async ({ versions }) => {
            const parsed = versions.map((value) => ({
                value,
                parts: parse(value),
            }));
            parsed.sort((a, b) => compareParsed(a.parts, b.parts));
            // Build metadata does not affect precedence, so equal versions
            // keep the caller's order and original strings.
            const sorted = parsed.map((entry) => entry.value);
            return {
                sorted,
                newest: sorted[sorted.length - 1],
                oldest: sorted[0],
                equal: parsed.every(
                    (entry) =>
                        compareParsed(entry.parts, parsed[0].parts) === 0,
                ),
            };
        },
    ],
    [
        "semver_satisfies",
        "Check whether a semantic version satisfies a SemVer range locally. Supports exact versions, > >= < <=, caret (^), tilde (~), x-ranges (1.2.x, 1.x, *), hyphen ranges (1.2.3 - 2.3.4), space-separated AND, and || OR. Build metadata is ignored. Prerelease versions only match a set that names a prerelease for the same major.minor.patch. Rejects malformed versions and ranges. No network or model calls.",
        {
            version: version.describe("Version to test, in SemVer 2.0.0 form"),
            range: z
                .string()
                .trim()
                .min(1)
                .max(200)
                .describe(
                    "SemVer range, for example ^1.2.3, >=1.0.0 <2.0.0, or 1.x || 2.x",
                ),
        },
        ({ version: value, range }) => {
            const parsed = parse(value);
            const sets = parseRange(range);
            return {
                version: value,
                range,
                satisfies: sets.some((set) => matchesSet(parsed, set)),
            };
        },
    ],
];
