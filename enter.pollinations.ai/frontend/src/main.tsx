import { INVITE_REF_COOKIE } from "@shared/auth/additional-fields.ts";
import { TRACKED_REFERRAL_REFS } from "@shared/http/referral-refs.ts";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { type FC, type PropsWithChildren, StrictMode } from "react";
import ReactDOM from "react-dom/client";
import { LoadError } from "./components/layout/dashboard-loading.tsx";
import { DashboardPending } from "./components/layout/dashboard-pending.tsx";
import { DASHBOARD_AUTH_FAILED_MESSAGE } from "./components/layout/dashboard-session-failure.ts";
import { config } from "./config";
import { routeTree } from "./routeTree.gen";

const ref = new URLSearchParams(window.location.search).get("ref");
if (ref && TRACKED_REFERRAL_REFS.includes(ref)) {
    navigator.sendBeacon(`${config.apiBaseUrl}/referral?ref=${ref}`);
} else if (ref && /^\d+$/.test(ref)) {
    // An invite link carries the inviter's GitHub id. The router's redirects
    // drop the query, so a cookie keeps it for the signup (enter's auth.ts).
    // biome-ignore lint/suspicious/noDocumentCookie: one synchronous write before the router loads
    document.cookie = `${INVITE_REF_COOKIE}=${ref}; path=/; max-age=2592000; samesite=lax`;
}

// Register the router instance for type safety
declare module "@tanstack/react-router" {
    interface Register {
        router: typeof router;
    }
}

const router = createRouter({
    routeTree,
    defaultErrorComponent: ({ error }) => (
        <div className="p-6">
            <LoadError onRetry={() => router.invalidate()}>
                {/* Only reviewed copy reaches the visitor, never internals. */}
                {error instanceof Error &&
                error.message === DASHBOARD_AUTH_FAILED_MESSAGE
                    ? error.message
                    : "Couldn’t load this page."}
            </LoadError>
        </div>
    ),
    defaultPendingMs: 0,
    defaultPendingMinMs: 0,
    defaultPendingComponent: DashboardPending,
});

const App: FC<PropsWithChildren> = () => {
    return <RouterProvider router={router} />;
};

const rootElement = document.getElementById("root");
if (!rootElement) throw new Error("Missing root element");

// Help is the only prerendered page the dashboard should replace.
if (
    !rootElement.innerHTML ||
    rootElement.firstElementChild?.hasAttribute("data-static-help")
) {
    ReactDOM.createRoot(rootElement).render(
        <StrictMode>
            <App />
        </StrictMode>,
    );
}
