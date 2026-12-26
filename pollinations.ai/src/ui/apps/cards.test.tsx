import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { DirectoryApp } from "../../data/publicStats";
import { AppRow } from "./cards";

const visibleText = (app: Partial<DirectoryApp>) =>
    renderToStaticMarkup(
        <AppRow app={{ name: "Demo", ...app } as DirectoryApp} />,
    ).replace(/<[^>]+>/g, " ");

it("spells out why an app stands out", () => {
    const text = visibleText({
        approved_date: new Date().toISOString(),
        byop: true,
        requests_24h: 100,
    });
    expect(text).toContain("New");
    expect(text).toContain("Popular");
    expect(text).toContain("Pollinations Pay");
});

it("adds no labels to an app without signals", () => {
    expect(visibleText({}).trim()).toBe("Demo");
});
