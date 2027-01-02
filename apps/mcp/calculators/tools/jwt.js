import { Temporal } from "temporal-polyfill";
import { z } from "zod";

// Largest instant Date can represent, in milliseconds from the Unix epoch.
const MAX_DATE_MILLISECONDS = 8.64e15;

function isoFromSeconds(seconds) {
    const milliseconds = seconds * 1000;
    // JSON numbers can be far outside Date's range; leave those unformatted.
    if (!(Math.abs(milliseconds) <= MAX_DATE_MILLISECONDS)) return null;
    return new Date(milliseconds).toISOString();
}

export const jwtTools = [
    [
        "jwt_inspect",
        "Inspect an already-decoded JWT locally: show the header's alg and check the claims' exp, nbf and iat against an optional instant (default now). Pass only decoded JSON objects, never the compact token, so no credential is sent or echoed. Does not verify any signature; the header and claims are unauthenticated. No network or model calls.",
        {
            header: z
                .record(z.string(), z.unknown())
                .describe(
                    'Decoded JWT header as a JSON object, for example {"alg":"HS256","typ":"JWT"}.',
                ),
            claims: z
                .record(z.string(), z.unknown())
                .describe(
                    'Decoded JWT claims (payload) as a JSON object, for example {"sub":"123","exp":1766361600}.',
                ),
            at: z
                .string()
                .min(1)
                .max(100)
                .optional()
                .describe(
                    "ISO 8601 instant with Z or an offset for checking exp and nbf; defaults to the current clock.",
                ),
        },
        ({ header, claims, at }) => {
            if (typeof header.alg !== "string" || header.alg === "")
                throw new Error("header.alg must be a non-empty string");

            let asOf;
            if (at === undefined) asOf = Temporal.Now.instant();
            else
                try {
                    asOf = Temporal.Instant.from(at);
                } catch {
                    throw new Error(
                        "at must be an ISO 8601 instant with Z or an offset",
                    );
                }

            const nowMilliseconds = asOf.epochMilliseconds;
            const timing = { asOf: asOf.toString() };
            if (typeof claims.exp === "number" && Number.isFinite(claims.exp)) {
                timing.expiresAt = isoFromSeconds(claims.exp);
                timing.expired = nowMilliseconds >= claims.exp * 1000;
            }
            if (typeof claims.nbf === "number" && Number.isFinite(claims.nbf)) {
                timing.notBefore = isoFromSeconds(claims.nbf);
                timing.notYetValid = nowMilliseconds < claims.nbf * 1000;
            }
            if (typeof claims.iat === "number" && Number.isFinite(claims.iat))
                timing.issuedAt = isoFromSeconds(claims.iat);

            return {
                algorithm: header.alg,
                timing,
                verified: false,
                note: "Decoded values only: no signature is checked, so the header and claims are unauthenticated. exp and nbf are compared against the local clock or at.",
            };
        },
    ],
];
