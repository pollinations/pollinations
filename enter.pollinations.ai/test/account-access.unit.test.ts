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

const pollinations = {
    name: "Octocat",
    email: "cat@example.com",
    image: "https://example.com/avatar",
};

it("omits the identity row when the provider repeats the Pollinations profile", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            pollinations,
            ...pollinations,
            handle: "octocat",
            email: "Cat@example.com",
            verified: true,
        }),
    );
    expect(html).toBe("");
});

it("keeps a different handle when the name, email and photo match", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            pollinations,
            ...pollinations,
            handle: "another-cat",
        }),
    );
    expect(html).toContain("@another-cat");
    expect(html).not.toContain("Octocat");
    expect(html).not.toContain(pollinations.email);
    expect(html).not.toContain("<img");
});

it("keeps a different Google email and photo when the name matches", () => {
    const html = renderToStaticMarkup(
        createElement(ProviderIdentity, {
            pollinations,
            name: pollinations.name,
            email: "work@example.com",
            verified: true,
            image: "https://example.com/other",
        }),
    );
    expect(html).toContain("work@example.com");
    expect(html).toContain("Verified");
    expect(html).toContain("https://example.com/other");
    expect(html).not.toContain("Octocat");
});
