import { expect, it, vi } from "vitest";

vi.mock("../frontend/src/config.ts", () => ({
    config: {
        apiBaseUrl: "https://enter.example/api",
        genBaseUrl: "https://gen.example",
    },
    genDocsUrl: () => "https://gen.example/docs",
}));

const { formatTimestamp } = await import(
    "../frontend/src/components/pollen/last-events-panel.tsx"
);

/** The API sends UTC wall-clock strings, e.g. "2026-12-20 12:35:00". */
function apiTimestampAtLocalTime(hour: number, minute: number): string {
    const local = new Date("2026-12-20T00:00:00Z");
    local.setHours(hour, minute, 0, 0);
    return local.toISOString().replace("T", " ").slice(0, 19);
}

it("formats event times in en-US, whatever the browser locale", () => {
    const value = apiTimestampAtLocalTime(13, 5);

    expect(formatTimestamp(value)).toBe("Dec 20, 13:05");
});

it("keeps the hour 24-hour, so midnight is 00:05 and not 12:05 AM", () => {
    const value = apiTimestampAtLocalTime(0, 5);

    expect(formatTimestamp(value)).toBe("Dec 20, 00:05");
    expect(formatTimestamp(value)).not.toMatch(/[AP]M/);
});
