import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { DevKit } from "./DevKit";

vi.mock("../../data/publicStats", () => ({
    useMcpServers: () => ({ data: [] }),
    usePlatformStats: () => ({
        data: {
            agents: 0,
            community: 0,
            kinds: { video: 2, "3d": 3 },
            newest: { "3d": ["Sample 3D model"] },
        },
    }),
}));

vi.mock("@pollinations/ui", () => {
    const icon = () => null;
    const box = ({ children }: { children: ReactNode }) => (
        <div>{children}</div>
    );
    const link = ({
        children,
        href,
    }: {
        children: ReactNode;
        href: string;
    }) => <a href={href}>{children}</a>;
    return {
        AppIcon: icon,
        AudioIcon: icon,
        BeakerIcon: icon,
        BookIcon: icon,
        ChatIcon: icon,
        CloudUploadIcon: icon,
        ExternalLinkIcon: icon,
        GlobeIcon: icon,
        ImageIcon: icon,
        LockIcon: icon,
        McpIcon: icon,
        RobotIcon: icon,
        SearchIcon: icon,
        SproutIcon: icon,
        TerminalIcon: icon,
        VideoIcon: icon,
        WalletIcon: icon,
        Chip: box,
        ContentHeader: icon,
        Heading: box,
        IconTile: icon,
        Surface: box,
        Text: box,
        ExternalLinkButton: link,
        InlineLink: link,
        LinkCard: link,
        cn: () => "",
        formatCount: (count: number) => String(count),
    };
});

vi.mock("@pollinations/ui/gen", () => ({
    modalityBgVar: () => "white",
    modalityTextColor: () => "black",
}));

vi.mock("@pollinations/ui/wallet", () => ({
    PaidChip: () => null,
}));

test("offers a labeled link for each model category counted in grouped cards", () => {
    const html = renderToStaticMarkup(<DevKit />);
    for (const [id, label] of [
        ["text", "Text"],
        ["decision", "Decision"],
        ["audio", "Audio"],
        ["realtime", "Realtime"],
        ["video", "Video"],
        ["3d", "3D"],
    ]) {
        expect(html).toContain(
            `<a href="https://enter.pollinations.ai/models?category=${id}">${label}</a>`,
        );
    }
    expect(html).toContain("Video &amp; 3D");
    expect(html).toContain("Sample 3D model");
});
