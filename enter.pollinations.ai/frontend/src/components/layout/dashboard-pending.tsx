import { AuthModalLoading } from "@pollinations/ui/auth";
import { StagingBar } from "@shared/staging-bar.tsx";
import { useRouterState } from "@tanstack/react-router";
import { config } from "../../config.ts";
import { PageLoading } from "./dashboard-loading.tsx";
import { DashboardShell } from "./dashboard-shell.tsx";

const pageTitles: Record<string, readonly string[]> = {
    "/news": ["News", "FAQ"],
    "/models": ["Models"],
    "/agents": ["Agents"],
    "/my-models": ["My listings"],
    "/sandboxes": ["Sandboxes"],
    "/media": ["Media"],
    "/keys": ["Keys"],
    "/pollen": ["Balances", "Top-up", "Billing"],
    "/activity": ["Overview", "Last events"],
    "/quests": ["Progress", "Leaderboard"],
    "/account": [
        "Profile",
        "Community",
        "Connected apps",
        "Need help?",
        "Delete account",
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
    const { pathname, dashboardReady } = useRouterState({
        select: (state) => ({
            pathname: state.location.pathname,
            dashboardReady: state.matches.some(
                (match) =>
                    match.routeId === "/_dashboard" &&
                    match.status === "success",
            ),
        }),
    });
    if (config.isolatedStaging) {
        return dashboardReady ? (
            <PageLoading
                titles={[
                    pathname === "/keys" ? "Keys" : "Staging test account",
                ]}
            />
        ) : (
            <AuthModalLoading
                title="Staging test account"
                subject={<StagingBar />}
                message="Checking your session…"
            />
        );
    }
    const titles = pageTitles[pathname];
    if (!titles) {
        const title = authTitles[pathname];
        return title ? <AuthModalLoading title={title} /> : null;
    }
    const content = <PageLoading titles={titles} />;
    // A child route waits inside the existing shell; the session check does not.
    return dashboardReady ? (
        content
    ) : (
        <DashboardShell>{content}</DashboardShell>
    );
}
