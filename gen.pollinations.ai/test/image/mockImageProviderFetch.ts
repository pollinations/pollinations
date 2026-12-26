import { vi } from "vitest";

/** An Azure Content Safety answer; categories not named are rated 0. */
export function contentSafetyResponse(
    severities: Record<string, number> = {},
): Response {
    return Response.json({
        categoriesAnalysis: ["Hate", "SelfHarm", "Sexual", "Violence"].map(
            (category) => ({ category, severity: severities[category] ?? 0 }),
        ),
    });
}

export function mockImageProviderFetch() {
    const providerFetch = vi.fn<typeof fetch>();
    vi.stubGlobal(
        "fetch",
        (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (
                url.hostname ===
                    "myceli-prod-eastus.cognitiveservices.azure.com" &&
                url.pathname.startsWith("/contentsafety/")
            ) {
                return Promise.resolve(contentSafetyResponse());
            }
            return providerFetch(input, init);
        },
    );
    return providerFetch;
}
