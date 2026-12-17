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
        createElement(ProviderIdentity, { name: "Octocat", handle: "octocat" }),
    );
    expect(html).toContain("@octocat");
    expect(html.match(/octocat/gi)).toHaveLength(1);
});

it("shows the provider name and handle when they differ", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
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
                email: "123@discord.invalid",
            }),
        ),
    ).toBe("");
});

it("shows the Google name, email and photo together on its provider card", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            name: "Octocat",
            email: "work@example.com",
            verified: true,
            image: "https://example.com/other",
        }),
    );
    expect(html).toContain("work@example.com");
    expect(html).toContain("Verified");
    expect(html).toContain("https://example.com/other");
    expect(html).toContain("Octocat");
});
