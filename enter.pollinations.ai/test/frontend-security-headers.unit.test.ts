import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

/**
 * The dashboard SPA (auth + OAuth consent screens) is served from the
 * Workers [assets] directory (wrangler.toml [assets] directory = "dist/client"),
 * and `frontend/public/_headers` is copied there by the Vite build
 * (publicDir "public" -> outDir ../dist/client). Cloudflare applies the
 * _headers rules to asset responses.
 */

type HeaderRules = Map<string, Map<string, string>>;

function parseHeadersFile(text: string): HeaderRules {
    const rules: HeaderRules = new Map();
    let current: Map<string, string> | undefined;
    for (const rawLine of text.split("\n")) {
        const line = rawLine.replace(/\r$/, "");
        if (!line.trim() || line.startsWith("#")) continue;
        if (!line.startsWith(" ") && !line.startsWith("\t")) {
            current = new Map();
            rules.set(line.trim(), current);
        } else if (current) {
            const [name, ...rest] = line.trim().split(": ");
            current.set(name, rest.join(": "));
        }
    }
    return rules;
}

function headerRules(): HeaderRules {
    const headersPath = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "../frontend/public/_headers",
    );
    return parseHeadersFile(readFileSync(headersPath, "utf8"));
}

test("dashboard assets set anti-framing headers on all routes", () => {
    const rules = headerRules();
    const all = rules.get("/*");
    expect(all).toBeDefined();

    // Clickjacking: the OAuth consent screen (/authorize, /grant) and the
    // signed-in dashboard pages must not be embeddable in a foreign origin.
    // The internal observability dashboard already enforces this via
    // frame-ancestors 'self'; the public SPA had neither CSP nor
    // X-Frame-Options.
    expect(all.get("X-Frame-Options")).toBe("DENY");
    expect(all.get("Content-Security-Policy")).toContain(
        "frame-ancestors 'none'",
    );
});

test("dashboard assets set content-sniffing and referrer hardening", () => {
    const all = headerRules().get("/*");
    expect(all).toBeDefined();
    expect(all.get("X-Content-Type-Options")).toBe("nosniff");
    expect(all.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(all.get("Strict-Transport-Security")).toBe(
        "max-age=31536000; includeSubDomains",
    );
});

test("existing X-Robots-Tag noindex rules are preserved", () => {
    const rules = headerRules();
    for (const route of [
        "/account",
        "/activity",
        "/keys",
        "/media",
        "/my-apps",
        "/my-models",
        "/pollen",
        "/top-up",
        "/edit-key",
        "/device",
        "/grant",
        "/authorize",
        "/sign-in",
        "/app/sign-in",
        "/error",
    ]) {
        expect(rules.get(route)?.get("X-Robots-Tag")).toBe("noindex");
    }
});
