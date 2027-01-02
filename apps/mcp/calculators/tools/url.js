import { z } from "zod";

// Ports that a scheme implies when the URL does not name one. The WHATWG parser already
// drops an explicit default port, so the effective port has to be put back to be useful:
// "https://example.com/" and "https://example.com:443/" are the same endpoint, and an agent
// comparing them needs one answer.
const DEFAULT_PORTS = {
    http: 80,
    https: 443,
    ws: 80,
    wss: 443,
    ftp: 21,
    ftps: 990,
};

const MAX_QUERY_KEYS = 100;
const MAX_QUERY_VALUES = 100;
const MAX_QUERY_VALUE_LENGTH = 2048;
const queryValue = z.string().max(MAX_QUERY_VALUE_LENGTH);

function parseQuery(search) {
    // No prototype, so keys such as "toString" or "__proto__" are ordinary parameters.
    const query = Object.create(null);
    // A key may appear more than once, and "a=1&a=2" is not the same as "a=2", so every value
    // is kept. URLSearchParams also decodes for us, which is what makes "q=a%20b" readable.
    for (const [key, value] of new URLSearchParams(search)) {
        if (query[key] === undefined) query[key] = [];
        query[key].push(value);
    }
    return query;
}

export const urlTools = [
    [
        "url_parse",
        "Split a URL into scheme, host (IPv6 without brackets), effective port (443 for https without one), path, decoded query values as arrays per key, and fragment; credentials are never returned. A relative URL is resolved against base, or refused without one.",
        {
            url: z
                .string()
                .min(1)
                .max(2048)
                .describe(
                    'The URL to split, absolute or relative, such as "https://user@[::1]:8443/a/b?q=x%20y&q=z#top".',
                ),
            base: z
                .string()
                .max(2048)
                .optional()
                .describe(
                    'Absolute URL to resolve a relative url against, such as "https://example.com/dir/".',
                ),
        },
        ({ url, base }) => {
            // Parse the URL on its own first. An absolute URL does not need the base, so a
            // base that is not a URL must not reject it, and `absolute` describes the
            // input rather than whether a base was passed.
            let parsed;
            let absolute = true;
            try {
                parsed = new URL(url);
            } catch {
                absolute = false;
                if (base === undefined)
                    throw new Error(
                        // Neither message quotes the input, which may carry credentials.
                        "url is not an absolute URL, and no base was given to resolve it against.",
                    );
                try {
                    parsed = new URL(url, base);
                } catch {
                    throw new Error("url cannot be resolved against base.");
                }
            }

            const scheme = parsed.protocol.replace(/:$/, "");
            const explicitPort =
                parsed.port === "" ? null : Number(parsed.port);
            return {
                // A relative reference only becomes absolute once a base resolves it, and the
                // caller benefits from knowing which happened.
                absolute,
                scheme,
                // WHATWG keeps the brackets on an IPv6 hostname; they delimit the literal
                // rather than being part of the address, so they come off here.
                host: parsed.hostname.replace(/^\[(.*)\]$/, "$1"),
                port:
                    explicitPort ??
                    (Object.hasOwn(DEFAULT_PORTS, scheme)
                        ? DEFAULT_PORTS[scheme]
                        : null),
                path: parsed.pathname,
                query: parseQuery(parsed.search),
                fragment: parsed.hash.replace(/^#/, ""),
            };
        },
    ],
    [
        "url_build",
        "Build an absolute URL from scheme, host, optional port, path, query values (a string or an array of strings per key; at most 100 keys and 100 values total, each value up to 2048 characters), and fragment. Components are encoded by the WHATWG URL parser; credentials are not accepted. Use url_parse to inspect the result.",
        {
            scheme: z.enum(["http", "https", "ws", "wss", "ftp", "ftps"]),
            host: z
                .string()
                .min(1)
                .max(253)
                .describe(
                    'Hostname or IP literal, without a port or scheme, such as "example.com" or "::1".',
                ),
            port: z.number().int().min(1).max(65535).optional(),
            path: z.string().max(2048).optional(),
            query: z
                .record(
                    z.string().max(256),
                    z.union([
                        queryValue,
                        z.array(queryValue).max(MAX_QUERY_VALUES),
                    ]),
                )
                .refine(
                    (query) =>
                        Object.keys(query).length <= MAX_QUERY_KEYS &&
                        Object.values(query).reduce(
                            (count, values) =>
                                count +
                                (Array.isArray(values) ? values.length : 1),
                            0,
                        ) <= MAX_QUERY_VALUES,
                    `query must contain at most ${MAX_QUERY_KEYS} keys and ${MAX_QUERY_VALUES} values in total.`,
                )
                .optional(),
            fragment: z.string().max(2048).optional(),
        },
        ({ scheme, host, port, path, query, fragment }) => {
            const value = host.trim();
            // A bare IPv6 literal is allowed with or without its surrounding brackets,
            // but a closing bracket must be the last character so ":port" cannot ride
            // along inside the host field.
            const hasBracket = value.includes("[") || value.includes("]");
            const bracketed = value.startsWith("[") && value.endsWith("]");
            if (
                value === "" ||
                value.includes("/") ||
                value.includes("?") ||
                value.includes("#") ||
                value.includes("@") ||
                value.includes("\\") ||
                (hasBracket && !bracketed)
            )
                throw new Error(
                    "host must be a bare hostname or IP literal, without a port, path, query, fragment or credentials.",
                );
            const authority =
                value.includes(":") && !value.startsWith("[")
                    ? `[${value}]`
                    : value;
            let parsed;
            try {
                parsed = new URL(
                    `${scheme}://${authority}${port === undefined ? "" : `:${port}`}/`,
                );
            } catch {
                throw new Error(
                    "scheme, host or port is not a valid URL authority.",
                );
            }
            if (path !== undefined) {
                const nextPath = path.startsWith("/") ? path : `/${path}`;
                parsed.pathname = nextPath;
                // WHATWG normalization treats backslashes as slashes and resolves dot
                // segments, so "\evil" and "/a/..//evil" both become a network-path
                // reference. Check the parsed pathname rather than the raw input.
                if (parsed.pathname.startsWith("//"))
                    throw new Error("path must not resolve to //.");
            }
            if (query !== undefined) {
                for (const [key, values] of Object.entries(query)) {
                    for (const item of Array.isArray(values)
                        ? values
                        : [values])
                        parsed.searchParams.append(key, item);
                }
            }
            if (fragment !== undefined) parsed.hash = fragment;
            return {
                url: parsed.href,
                scheme: parsed.protocol.replace(/:$/, ""),
                host: parsed.hostname.replace(/^\[(.*)\]$/, "$1"),
                port:
                    parsed.port === ""
                        ? Object.hasOwn(
                              DEFAULT_PORTS,
                              parsed.protocol.replace(/:$/, ""),
                          )
                            ? DEFAULT_PORTS[parsed.protocol.replace(/:$/, "")]
                            : null
                        : Number(parsed.port),
                path: parsed.pathname,
                query: parseQuery(parsed.search),
                fragment: parsed.hash.replace(/^#/, ""),
            };
        },
    ],
];
