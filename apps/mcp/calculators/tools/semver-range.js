import { z } from "zod";
import { compareSemver, parseSemver } from "./versions.js";

const PART = "(?:0|[1-9]\\d*|[*xX])";
const PRERELEASE =
    "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*";
const BUILD = "[0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*";
const PARTIAL = new RegExp(
    `^(${PART})(?:\\.(${PART})(?:\\.(${PART}))?)?(?:-(${PRERELEASE}))?(?:\\+(${BUILD}))?$`,
);
const OPERATOR = /^(>=|<=|>|<|=|\^|~)$/;
const PREFIXED = /^(>=|<=|>|<|=|\^|~)?(.+)$/;

function isWildcard(token) {
    return (
        token === undefined || token === "*" || token === "x" || token === "X"
    );
}

function ver(major, minor = 0n, patch = 0n, prerelease = []) {
    return { major, minor, patch, prerelease };
}

function cmp(op, target, explicitPrerelease = target.prerelease.length > 0) {
    return { op, target, explicitPrerelease };
}

// Synthetic `<X.Y.Z-0` upper bound excludes prereleases of `X.Y.Z` even when
// `include_prerelease` is enabled, matching npm/node-semver behavior.
function ltZero(major, minor = 0n, patch = 0n) {
    return cmp("<", ver(major, minor, patch, ["0"]), false);
}

function parsePartial(token) {
    const match = PARTIAL.exec(token);
    if (match === null) {
        throw new Error(`Invalid SemVer range comparator: ${token}`);
    }
    const [, rawMajor, rawMinor, rawPatch, rawPre, rawBuild] = match;
    const majorWild = isWildcard(rawMajor);
    const minorWild = isWildcard(rawMinor);
    const patchWild = isWildcard(rawPatch);

    if (
        (majorWild && (!minorWild || !patchWild)) ||
        (minorWild && !patchWild)
    ) {
        throw new Error(`Invalid wildcard version in SemVer range: ${token}`);
    }
    if (
        (rawPre !== undefined || rawBuild !== undefined) &&
        (majorWild || minorWild || patchWild)
    ) {
        throw new Error(
            `Prerelease or build metadata requires a full version: ${token}`,
        );
    }

    return {
        major: majorWild ? null : BigInt(rawMajor),
        minor: minorWild ? null : BigInt(rawMinor),
        patch: patchWild ? null : BigInt(rawPatch),
        prerelease: rawPre === undefined ? [] : rawPre.split("."),
    };
}

function expandComparator(op, p) {
    switch (op) {
        case "^": {
            if (p.major === null) return [];
            if (p.minor === null) {
                return [cmp(">=", ver(p.major)), ltZero(p.major + 1n)];
            }
            if (p.patch === null) {
                const upper =
                    p.major === 0n
                        ? ltZero(0n, p.minor + 1n)
                        : ltZero(p.major + 1n);
                return [cmp(">=", ver(p.major, p.minor)), upper];
            }
            const lower = cmp(
                ">=",
                ver(p.major, p.minor, p.patch, p.prerelease),
            );
            if (p.major > 0n) return [lower, ltZero(p.major + 1n)];
            if (p.minor > 0n) return [lower, ltZero(0n, p.minor + 1n)];
            return [lower, ltZero(0n, 0n, p.patch + 1n)];
        }
        case "~": {
            if (p.major === null) return [];
            if (p.minor === null) {
                return [cmp(">=", ver(p.major)), ltZero(p.major + 1n)];
            }
            return [
                cmp(">=", ver(p.major, p.minor, p.patch ?? 0n, p.prerelease)),
                ltZero(p.major, p.minor + 1n),
            ];
        }
        case "":
        case "=": {
            if (p.major === null) return [];
            if (p.minor === null) {
                return [cmp(">=", ver(p.major)), ltZero(p.major + 1n)];
            }
            if (p.patch === null) {
                return [
                    cmp(">=", ver(p.major, p.minor)),
                    ltZero(p.major, p.minor + 1n),
                ];
            }
            return [cmp("=", ver(p.major, p.minor, p.patch, p.prerelease))];
        }
        case ">=": {
            if (p.major === null) return [];
            return [
                cmp(
                    ">=",
                    ver(p.major, p.minor ?? 0n, p.patch ?? 0n, p.prerelease),
                ),
            ];
        }
        case ">": {
            if (p.major === null) return [ltZero(0n)];
            if (p.minor === null) return [cmp(">=", ver(p.major + 1n))];
            if (p.patch === null) {
                return [cmp(">=", ver(p.major, p.minor + 1n))];
            }
            return [cmp(">", ver(p.major, p.minor, p.patch, p.prerelease))];
        }
        case "<": {
            if (p.major === null) return [ltZero(0n)];
            if (p.minor === null) return [ltZero(p.major)];
            if (p.patch === null) return [ltZero(p.major, p.minor)];
            return [cmp("<", ver(p.major, p.minor, p.patch, p.prerelease))];
        }
        case "<=": {
            if (p.major === null) return [];
            if (p.minor === null) return [ltZero(p.major + 1n)];
            if (p.patch === null) return [ltZero(p.major, p.minor + 1n)];
            return [cmp("<=", ver(p.major, p.minor, p.patch, p.prerelease))];
        }
        default:
            throw new Error(`Unsupported SemVer operator: ${op}`);
    }
}

function expandHyphen(left, right) {
    const comparators = [];
    if (left.major !== null) {
        comparators.push(
            cmp(
                ">=",
                ver(
                    left.major,
                    left.minor ?? 0n,
                    left.patch ?? 0n,
                    left.prerelease,
                ),
            ),
        );
    }
    if (right.major !== null) {
        if (right.minor === null) {
            comparators.push(ltZero(right.major + 1n));
        } else if (right.patch === null) {
            comparators.push(ltZero(right.major, right.minor + 1n));
        } else {
            comparators.push(
                cmp(
                    "<=",
                    ver(
                        right.major,
                        right.minor,
                        right.patch,
                        right.prerelease,
                    ),
                ),
            );
        }
    }
    return comparators;
}

function parseComparatorSet(clause) {
    const trimmed = clause.trim();
    if (!trimmed) {
        throw new Error("Invalid SemVer range: empty comparator set");
    }
    const tokens = trimmed.split(/\s+/);
    if (tokens.includes("-")) {
        if (tokens.length !== 3 || tokens[1] !== "-") {
            throw new Error(`Invalid SemVer hyphen range: ${trimmed}`);
        }
        return expandHyphen(parsePartial(tokens[0]), parsePartial(tokens[2]));
    }

    const comparators = [];
    for (let i = 0; i < tokens.length; i++) {
        let op = "";
        let verToken = tokens[i];
        if (OPERATOR.test(verToken)) {
            op = verToken;
            i += 1;
            if (i >= tokens.length) {
                throw new Error(
                    `Missing version after operator "${op}" in SemVer range`,
                );
            }
            verToken = tokens[i];
        } else {
            const match = PREFIXED.exec(verToken);
            if (match === null) {
                throw new Error(`Invalid SemVer range comparator: ${verToken}`);
            }
            op = match[1] ?? "";
            verToken = match[2];
        }
        comparators.push(...expandComparator(op, parsePartial(verToken)));
    }
    return comparators;
}

function parseRange(range) {
    if (!range.trim()) {
        throw new Error("Invalid SemVer range: range must not be empty");
    }
    return range.split("||").map(parseComparatorSet);
}

function satisfiesComparator(version, { op, target }) {
    const order = compareSemver(version, target);
    switch (op) {
        case "=":
            return order === 0;
        case ">":
            return order > 0;
        case ">=":
            return order >= 0;
        case "<":
            return order < 0;
        case "<=":
            return order <= 0;
        default:
            return false;
    }
}

function satisfiesSet(version, comparators, includePrerelease) {
    for (const comparator of comparators) {
        if (!satisfiesComparator(version, comparator)) return false;
    }
    if (version.prerelease.length === 0 || includePrerelease) return true;
    return comparators.some(
        ({ target, explicitPrerelease }) =>
            explicitPrerelease &&
            target.major === version.major &&
            target.minor === version.minor &&
            target.patch === version.patch,
    );
}

const version = z
    .string()
    .min(5)
    .max(100)
    .describe(
        "Semantic version, for example 1.2.3, 2.0.0-rc.1, or 1.0.0+build.5",
    );

export const semverRangeTools = [
    [
        "match_semver_range",
        "Evaluate an npm/SemVer 2.0.0 range expression against a list of semantic versions locally. Supports =, >, >=, <, <=, bare versions, caret (^), tilde (~), wildcards (*, x, X, 1.x, 1.2.x), hyphen ranges (1.2.3 - 2.3.4), space-separated AND comparators, and || OR unions. Follows the SemVer/npm prerelease rule unless include_prerelease is true. Returns matching and non-matching versions sorted ascending, plus maxSatisfying and minSatisfying. No network or model calls.",
        {
            range: z
                .string()
                .min(1)
                .max(200)
                .describe(
                    "SemVer range expression, for example ^1.2.3, ~1.2, 1.2.3 - 2.3.4, or >=1.0.0 <2.0.0 || ^3.0.0",
                ),
            versions: z
                .array(version)
                .min(1)
                .max(100)
                .describe("Semantic versions to evaluate against the range"),
            include_prerelease: z
                .boolean()
                .optional()
                .default(false)
                .describe(
                    "When true, allow prerelease versions to match comparator sets without an explicit prerelease tag on the same major.minor.patch tuple",
                ),
        },
        async ({ range, versions, include_prerelease }) => {
            const comparatorSets = parseRange(range);
            const parsed = versions.map((value) => ({
                value,
                parts: parseSemver(value),
            }));
            parsed.sort((a, b) => compareSemver(a.parts, b.parts));

            const matching = [];
            const nonMatching = [];
            for (const entry of parsed) {
                const ok = comparatorSets.some((set) =>
                    satisfiesSet(entry.parts, set, include_prerelease),
                );
                if (ok) matching.push(entry.value);
                else nonMatching.push(entry.value);
            }

            return {
                range,
                matching,
                nonMatching,
                maxSatisfying:
                    matching.length > 0 ? matching[matching.length - 1] : null,
                minSatisfying: matching.length > 0 ? matching[0] : null,
            };
        },
    ],
];
