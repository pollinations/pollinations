import { PolliProvider } from "@pollinations/sdk/react";
import { ConfirmationDialog, UploadedFileTile } from "@pollinations/ui";
import {
    createMemoryHistory,
    createRootRoute,
    createRoute,
    createRouter,
    RouterProvider,
} from "@tanstack/react-router";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { validatePlaySearch } from "../../routes/-play-search";
import { NewChatButton } from "./AgentChat";
import { Playground } from "./Playground";

// React Test Renderer has no DOM portal; keep the real dialog actions.
vi.mock("@ark-ui/react/portal", () => ({ Portal: () => null }));
vi.mock("@ark-ui/react/dialog", async (original) => {
    const real = await original<typeof import("@ark-ui/react/dialog")>();
    return {
        ...real,
        Dialog: {
            ...real.Dialog,
            Root: ({ children }: { children: React.ReactNode }) => children,
        },
    };
});
vi.mock("@pollinations/ui/app-user-menu/sdk", () => ({
    AppUserMenu: () => null,
}));

it("keeps attachments on cancel and removes them on confirming New chat", async () => {
    const model = "community/test/agent";
    const params = { task: "agent", model };
    const image = new File(["image"], "draft.png", { type: "image/png" });
    const video = new File(["video"], "draft.mp4", { type: "video/mp4" });
    const saved = new Map([
        [
            "play-agent-threads",
            JSON.stringify({
                owner: "1dlq65w", // owner tag for sk_test
                threads: {
                    [model]: [
                        {
                            id: "1",
                            prompt: "Previous turn",
                            items: [],
                            status: "done",
                        },
                    ],
                },
            }),
        ],
    ]);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const storage = {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => saved.set(key, value),
        removeItem: (key: string) => saved.delete(key),
    };
    saved.set("polli::token", "sk_test");
    vi.stubGlobal("sessionStorage", storage);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
        const path = new URL(String(url)).pathname;
        if (path === "/models/stats") return Response.json({ data: [] });
        expect(path).toBe("/models");
        return Response.json([
            {
                id: model,
                name: model,
                title: "Test agent",
                category: "text",
                agent: true,
                community: true,
                verified: true,
                input_modalities: ["text", "image", "video"],
                supported_endpoints: ["/v1/responses"],
            },
        ]);
    });
    function Page() {
        return (
            <Playground
                drafts={{
                    agent: {
                        params,
                        referenceImages: [image],
                        videoReferences: [
                            { id: "clip", media: "video", file: video },
                        ],
                        audioFiles: [],
                    },
                }}
            />
        );
    }

    const root = createRootRoute();
    const route = createRoute({
        getParentRoute: () => root,
        path: "/play",
        validateSearch: validatePlaySearch,
        component: Page,
    });
    let view: ReactTestRenderer | undefined;
    try {
        vi.stubGlobal("window", {
            location: new URL("https://pollinations.ai/play"),
        });
        vi.stubGlobal("document", {
            addEventListener() {},
            removeEventListener() {},
        });
        vi.stubGlobal("self", window);
        const router = createRouter({
            // The Node renderer exercises client navigation, not SSR.
            isServer: false,
            routeTree: root.addChildren([route]),
            history: createMemoryHistory({
                initialEntries: [
                    "/play?task=agent&model=community%2Ftest%2Fagent",
                ],
            }),
        });
        await router.load();
        await act(async () => {
            view = create(
                <PolliProvider storage={storage}>
                    <RouterProvider router={router} />
                </PolliProvider>,
            );
        });
        const newChat = () => view?.root.findByType(NewChatButton);
        await vi.waitFor(() => expect(newChat()).toBeDefined());
        const files = () =>
            view?.root
                .findAllByType(UploadedFileTile)
                .map((node) => node.props.file);
        const dialog = () => newChat()?.findByType(ConfirmationDialog);
        const openDialog = () =>
            newChat()?.findByType("button").props.onClick();
        expect(files()).toEqual([image, video]);
        await act(async () => openDialog());
        expect(dialog()?.props.open).toBe(true);
        await act(async () => dialog()?.props.onCancel());
        expect(files()).toEqual([image, video]);
        await act(async () => openDialog());
        await act(async () => dialog()?.props.onConfirm());
        expect(files()).toEqual([]);
    } finally {
        if (view) await act(async () => view?.unmount());
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    }
});
