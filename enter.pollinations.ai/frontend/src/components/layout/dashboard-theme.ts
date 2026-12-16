// Intent maps live per-primitive now: Button/Surface/IconButton support
// `danger`; Chip supports generic label intents (news/alpha/neutral).
// See each component's file for its own ChipIntent / SurfaceIntent / etc.
import {
    AccountIcon,
    BeakerIcon,
    BotIcon,
    ChatIcon,
    CloudUploadIcon,
    ImageIcon,
    LockIcon,
    McpIcon,
    NewspaperIcon,
    SproutIcon,
    TerminalIcon,
    TrendUpIcon,
    WalletIcon,
} from "@pollinations/ui";
import type { ComponentType } from "react";

/**
 * Groups of drawer rows: Pollinations' resources, then your pages (what you
 * your balances, then what you build). "account" is Settings, reached from
 * your name under them.
 */
export type DashboardNavGroup = "account" | "yours" | "resources";

export const DASHBOARD_NAV_ITEMS = [
    {
        id: "pollen",
        to: "/pollen",
        label: "Credits",
        icon: WalletIcon,
        group: "yours",
    },
    {
        id: "quests",
        to: "/quests",
        label: "Quests",
        icon: SproutIcon,
        group: "yours",
    },
    {
        id: "my-models",
        to: "/my-models",
        label: "My listings",
        icon: CloudUploadIcon,
        group: "yours",
    },
    { id: "keys", to: "/keys", label: "Keys", icon: LockIcon, group: "yours" },
    {
        id: "media",
        to: "/media",
        label: "Media",
        icon: ImageIcon,
        group: "yours",
    },
    {
        id: "activity",
        to: "/activity",
        label: "Activity",
        icon: TrendUpIcon,
        group: "yours",
    },
    {
        id: "account",
        to: "/account",
        label: "Settings",
        icon: AccountIcon,
        group: "account",
    },
    {
        id: "models",
        to: "/models",
        label: "Models",
        icon: BeakerIcon,
        group: "resources",
    },
    {
        id: "agents",
        to: "/agents",
        search: { view: undefined },
        label: "Agents",
        icon: BotIcon,
        group: "resources",
    },
    {
        id: "mcp",
        to: "/agents",
        search: { view: "mcp" },
        label: "MCP",
        icon: McpIcon,
        group: "resources",
    },
    // One row for sandboxes, in the catalog: its page lists the templates
    // for everyone and, above them, the ones you run.
    {
        id: "sandboxes",
        to: "/sandboxes",
        label: "Sandboxes",
        icon: TerminalIcon,
        group: "resources",
    },
    {
        id: "news",
        to: "/news",
        label: "News",
        icon: NewspaperIcon,
        group: "resources",
    },
    {
        id: "help",
        to: "/help",
        label: "Help",
        icon: ChatIcon,
        group: "resources",
    },
] as const satisfies readonly {
    id: string;
    to: string;
    search?: { view?: string };
    label: string;
    icon: ComponentType<{ className?: string }>;
    group: DashboardNavGroup;
}[];

export type DashboardPage = (typeof DASHBOARD_NAV_ITEMS)[number]["id"];
export type DashboardPath = (typeof DASHBOARD_NAV_ITEMS)[number]["to"];

/**
 * The drawer row for a page. Agents and MCP share /agents; its `view` search
 * param tells them apart.
 */
export function navItemFor(path: string, view?: unknown) {
    const rows = DASHBOARD_NAV_ITEMS.filter((item) => item.to === path);
    if (rows.length < 2) return rows[0];
    return rows.find(
        (item) => ("search" in item ? item.search.view : undefined) === view,
    );
}

export function isDashboardPath(path: string): boolean {
    return DASHBOARD_NAV_ITEMS.some((item) => item.to === path);
}

// Signed out, Quests joins the catalog before Sandboxes.
const signedOutQuests = DASHBOARD_NAV_ITEMS.filter(
    (item) => item.id === "quests",
).map((item) => ({ ...item, group: "resources" as const }));

const resources = DASHBOARD_NAV_ITEMS.filter(
    (item) => item.group === "resources",
);
const sandboxIndex = resources.findIndex((item) => item.id === "sandboxes");

export const SIGNED_OUT_NAV_ITEMS = [
    ...resources.slice(0, sandboxIndex),
    ...signedOutQuests,
    ...resources.slice(sandboxIndex),
];
