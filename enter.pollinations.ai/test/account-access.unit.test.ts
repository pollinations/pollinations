import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AccessChips } from "../frontend/src/components/account/access-chips.tsx";
import { ProviderIdentity } from "../frontend/src/components/account/provider-identity.tsx";

it("shows Google grants once per permission, including equivalent scope names", () => {
    const html = renderToStaticMarkup(
        createElement(AccessChips, {
            connected: true,
            scopes: [
                "openid",
                "https://www.googleapis.com/auth/userinfo.profile",
                "profile",
                "https://www.googleapis.com/auth/userinfo.email",
            ],
        }),
    );
    expect(html).toContain("Access granted");
    expect(html).not.toContain("googleapis.com");
    for (const label of ["Profile", "Identity", "Email"]) {
        expect(
            html.match(new RegExp(`aria-label="${label}"`, "g")),
        ).toHaveLength(1);
    }
});

it("distinguishes requested permissions from granted access", () => {
    const html = renderToStaticMarkup(
        createElement(AccessChips, {
            connected: false,
            scopes: ["identify", "email"],
        }),
    );
    expect(html).toContain("Access requested");
    expect(html).not.toContain("Access granted");
    expect(html).not.toContain("Servers");
});

it("does not imply unreported access for a connected account", () => {
    expect(
        renderToStaticMarkup(
            createElement(AccessChips, { connected: true, scopes: [] }),
        ),
    ).toBe("");
    const html = renderToStaticMarkup(
        createElement(AccessChips, { connected: true, scopes: ["read:user"] }),
    );
    expect(html).toContain('aria-label="Profile"');
    expect(html).not.toContain('aria-label="Email"');
});

it("shows a GitHub handle once when it doubles as the display name", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            providerName: "GitHub",
            scopes: ["read:user"],
            name: "Octocat",
            handle: "octocat",
        }),
    );
    expect(html).toContain("@octocat");
    expect(html.match(/octocat/gi)).toHaveLength(1);
});

it("uses the GitHub account ID for older links without a saved photo", () => {
    const props = {
        providerName: "GitHub",
        scopes: ["read:user"],
        handle: "octocat",
        githubId: "12345",
    };
    const fallback = renderToStaticMarkup(
        createElement(ProviderIdentity, props),
    );
    expect(fallback).toContain(
        'src="https://avatars.githubusercontent.com/u/12345?s=32"',
    );
    const saved = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            ...props,
            image: "https://example.com/avatar",
        }),
    );
    expect(saved).toContain('src="https://example.com/avatar"');
    expect(saved).not.toContain("avatars.githubusercontent.com");
});

it("shows the provider name and handle when they differ", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            providerName: "GitHub",
            scopes: ["read:user"],
            name: "Octocat",
            handle: "another-cat",
        }),
    );
    expect(html).toContain("Octocat · @another-cat");
});

it("omits a blank identity and the internal Discord placeholder", () => {
    expect(
        renderToStaticMarkup(
            createElement(ProviderIdentity, {
                providerName: "Discord",
                scopes: [],
                email: "123@discord.invalid",
            }),
        ),
    ).toBe("");
});

it("shows the Google name, email and photo together on its provider card", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            providerName: "Google",
            scopes: ["email", "profile", "openid"],
            name: "Octocat",
            email: "work@example.com",
            verified: true,
            image: "https://example.com/other",
        }),
    );
    expect(html).toContain("work@example.com");
    expect(html).toContain("Email verified by Google");
    expect(html).not.toContain("Access granted");
    expect(html).not.toContain('aria-label="Identity"');
    expect(html).not.toContain('aria-label="Profile"');
    expect(html).not.toContain('aria-label="Email"');
    expect(html).toContain("https://example.com/other");
    expect(html).toContain("Octocat");
});

it("keeps extra permissions and an unverified warning alongside real values", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            providerName: "Discord",
            scopes: ["identify", "email", "guilds"],
            handle: "cat",
            email: "cat@example.com",
            verified: false,
        }),
    );
    expect(html).toContain("Email not verified by Discord");
    expect(html).toContain('aria-label="Servers"');
    expect(html).not.toContain("Email verified by");
});
