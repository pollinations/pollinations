import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { LegalPage } from "./LegalPage";

vi.mock("@tanstack/react-router", () => ({
    useLocation: () => "",
}));

describe("LegalPage", () => {
    it("offers a retry after a failed Markdown load", async () => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response("no", { status: 503 }))
            .mockResolvedValueOnce(
                new Response("# Privacy Policy\n\nWe keep it short."),
            );
        vi.stubGlobal("fetch", fetchMock);

        let renderer!: ReactTestRenderer;
        try {
            await act(async () => {
                renderer = create(
                    <LegalPage
                        markdownPath="/legal/PRIVACY_POLICY.md"
                        errorLabel="privacy policy"
                    />,
                );
                await Promise.resolve();
            });

            expect(JSON.stringify(renderer.toJSON())).toContain(
                "could not be loaded",
            );
            const retry = renderer.root.findByType("button");
            expect(JSON.stringify(retry.props.children)).toContain(
                "Try again",
            );

            await act(async () => {
                retry.props.onClick();
                await Promise.resolve();
            });

            expect(fetchMock).toHaveBeenCalledTimes(2);
            const text = JSON.stringify(renderer.toJSON());
            expect(text).toContain("Privacy Policy");
            expect(text).toContain("We keep it short.");
        } finally {
            await act(async () => renderer?.unmount());
            vi.unstubAllGlobals();
        }
    });
});
