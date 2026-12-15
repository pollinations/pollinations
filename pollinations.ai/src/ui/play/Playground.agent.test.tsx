import {
    ConfirmationDialog,
    FileUpload,
    UploadedFileTile,
} from "@pollinations/ui";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { NewChatButton } from "./AgentChat";
import { Playground } from "./Playground";

const fake = vi.hoisted(() => ({
    clear: vi.fn(),
    send: vi.fn(),
    navigate: vi.fn(),
    search: { task: "agent" as const, model: "community/test/agent" },
    allowed: new Set<string>(),
    models: [
        {
            id: "community/test/agent",
            name: "community/test/agent",
            title: "Test agent",
            category: "text",
            agent: true,
            community: true,
            verified: true,
            input_modalities: ["text", "image", "video"],
            supported_endpoints: ["/v1/responses"],
        },
    ],
}));

vi.mock("@tanstack/react-router", async (original) => ({
    ...(await original<typeof import("@tanstack/react-router")>()),
    Link: ({ children }: { children: React.ReactNode }) => (
        <span>{children}</span>
    ),
    useNavigate: () => fake.navigate,
    useSearch: () => fake.search,
}));

vi.mock("@pollinations/sdk/react", async (original) => ({
    ...(await original<typeof import("@pollinations/sdk/react")>()),
    useAuthState: () => ({ isLoggedIn: false, isHydrated: true }),
    useAuthActions: () => ({ login: vi.fn() }),
    useModelCatalog: () => ({
        models: fake.models,
        allowedModelIds: fake.allowed,
        isLoading: false,
    }),
}));

vi.mock("@pollinations/ui", async (original) => ({
    ...(await original<typeof import("@pollinations/ui")>()),
    // The real trigger still decides when to run either action. A portal is
    // unnecessary for this test renderer.
    ConfirmationDialog: () => null,
    Dropdown: () => null,
    FileUpload: () => null,
    InfoTip: () => null,
    UploadedFileTile: () => null,
    VideoRecorder: () => null,
}));

vi.mock("@pollinations/ui/app-user-menu/sdk", () => ({
    AppUserMenu: () => null,
}));

vi.mock("./AgentChat", async (original) => ({
    ...(await original<typeof import("./AgentChat")>()),
    AgentChat: ({ attachments }: { attachments: React.ReactNode }) =>
        attachments,
    useAgentChat: () => ({
        draft: "Unsent draft",
        turns: [{ id: "old-conversation" }],
        busy: false,
        clear: fake.clear,
        send: fake.send,
    }),
}));

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it("keeps draft files on cancel and removes them when New chat is confirmed", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (url) => {
            expect(String(url)).toMatch(/\/models\/stats$/);
            return Response.json({ data: [] });
        });
    const image = new File(["image"], "draft.png", { type: "image/png" });
    const video = new File(["video"], "draft.mp4", { type: "video/mp4" });
    let view!: ReactTestRenderer;
    try {
        await act(async () => {
            view = create(
                <Playground
                    drafts={{
                        agent: {
                            params: fake.search,
                            referenceImages: [image],
                            videoReferences: [
                                { id: "clip", media: "video", file: video },
                            ],
                            audioFiles: [],
                        },
                    }}
                />,
            );
        });
        const imageFiles = () =>
            view.root
                .findAllByType(FileUpload)
                .find((node) => node.props.label === "Image")?.props.value;
        const videoFiles = () =>
            view.root
                .findAllByType(UploadedFileTile)
                .map((node) => node.props.file);
        const newChat = () => view.root.findByType(NewChatButton);
        const trigger = () => newChat().findByType("button");
        const dialog = () => newChat().findByType(ConfirmationDialog);

        expect(imageFiles()).toEqual([image]);
        expect(videoFiles()).toEqual([video]);
        await act(async () => trigger().props.onClick());
        expect(dialog().props.open).toBe(true);
        await act(async () => dialog().props.onCancel());
        expect(fake.clear).not.toHaveBeenCalled();
        expect(imageFiles()).toEqual([image]);
        expect(videoFiles()).toEqual([video]);

        await act(async () => trigger().props.onClick());
        await act(async () => dialog().props.onConfirm());
        expect(fake.clear).toHaveBeenCalledOnce();
        expect(imageFiles()).toEqual([]);
        expect(videoFiles()).toEqual([]);
        expect(fake.send).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
        if (view) await act(async () => view.unmount());
    }
});
