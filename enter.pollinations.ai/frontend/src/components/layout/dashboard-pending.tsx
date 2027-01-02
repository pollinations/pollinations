import { AuthModalLoading } from "@pollinations/ui/auth";
import { useRouterState } from "@tanstack/react-router";
import { type PageCard, PageLoading } from "./dashboard-loading.tsx";
import { DashboardShell } from "./dashboard-shell.tsx";

// Each card's height is that of its own loading state, controls included, so
// nothing moves when the page takes over.
const pageCards: Record<string, readonly PageCard[]> = {
    "/news": [
        ["Updates", "h-287"],
        ["Changelog", "h-212"],
    ],
    "/help": [["Start Here", "h-81"]],
    "/models": [["Models", "h-308"]],
    "/agents": [["Agents", "h-308"]],
    "/agents?view=mcp": [["MCP", "h-308"]],
    "/my-models": [["My listings", "h-55"]],
    "/sandboxes": [["Sandboxes", "h-322 sm:h-200"]],
    "/media": [["Media", "h-204"]],
    "/keys": [["Keys", "h-143"]],
    "/pollen": [
        ["Balances", "h-52 sm:h-56"],
        ["Top-up", "h-105 sm:h-64"],
        ["Billing", "h-77 sm:h-47"],
    ],
    "/activity": [
        ["Overview", "h-160 sm:h-138"],
        ["Last events", "h-160"],
    ],
    "/quests": [
        ["Progress", "h-79 sm:h-53"],
        ["Quests", "h-357 sm:h-247"],
        ["Leaderboard", "h-62"],
    ],
    "/account": [
        ["Profile", "h-94"],
        ["Connected apps", "h-214 sm:h-179"],
        ["Delete account", "h-43 sm:h-20"],
    ],
};

const authTitles: Record<string, string> = {
    "/sign-in": "Sign in",
    "/app/sign-in": "Sign in to Pollinations",
    "/authorize": "Connect",
    "/device": "Allow your device",
    "/edit-key": "Edit key",
    "/top-up": "Top-up",
};

export function DashboardPending() {
    const { page, dashboardReady } = useRouterState({
        select: (state) => ({
            // MCP is a view of the Agents page with its own title.
            page:
                state.location.pathname === "/agents" &&
                (state.location.search as { view?: unknown }).view === "mcp"
                    ? "/agents?view=mcp"
                    : state.location.pathname,
            dashboardReady: state.matches.some(
                (match) =>
                    match.routeId === "/_dashboard" &&
                    match.status === "success",
            ),
        }),
    });
    const cards = pageCards[page];
    if (!cards) {
        const title = authTitles[page];
        return title ? <AuthModalLoading title={title} /> : null;
    }
    const content = <PageLoading cards={cards} />;
    // A child route waits inside the existing shell; the session check does not.
    return dashboardReady ? (
        content
    ) : (
        <DashboardShell sessionLoading>{content}</DashboardShell>
    );
}
