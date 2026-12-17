import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { AccessChips } from "../frontend/src/components/account/access-chips.tsx";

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
