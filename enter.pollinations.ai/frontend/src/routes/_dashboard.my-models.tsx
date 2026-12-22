import { Await, createFileRoute, redirect } from "@tanstack/react-router";
import { Suspense, useDeferredValue, useEffect, useState } from "react";
import { Deployments } from "../components/community-endpoints";
import { MyApps, SubmitAppButton } from "../components/my-apps.tsx";
import { Route as DashboardRoute, useDashboardRetry } from "./_dashboard.tsx";

export const Route = createFileRoute("/_dashboard/my-models")({
    // Agents is the default tab; Models and Apps are named in the address.
    validateSearch: (
        search: Record<string, unknown>,
    ): { tab?: "models" | "apps" } => ({
        tab:
            search.tab === "models" || search.tab === "apps"
                ? search.tab
                : undefined,
    }),
    beforeLoad: ({ context, location, search }) => {
        if (!context.user && !context.sessionUnavailable) {
            throw redirect({
                to: "/sign-in",
                search: { next: location.href },
            });
        }
        // My Models had Agents and Models sections; #models opened the second.
        if (location.hash === "models" && !search.tab) {
            throw redirect({
                to: "/my-models",
                search: { tab: "models" },
                replace: true,
            });
        }
    },
    component: MyModelsPage,
});

function MyModelsPage() {
    const retry = useDashboardRetry("profile");
    const retryApps = useDashboardRetry("apps");
    const { profile, apps, user } = useDeferredValue(
        DashboardRoute.useLoaderData(),
    );
    // Not awaited: the tabs and listings don't wait for the profile, and a
    // refresh keeps the last one meanwhile.
    const [details, setDetails] = useState<Awaited<typeof profile>>();
    useEffect(() => {
        let cancelled = false;
        void profile.then((loaded) => {
            if (!cancelled) setDetails(loaded);
        });
        return () => {
            cancelled = true;
        };
    }, [profile]);
    const githubConnected = Boolean(user?.githubId);
    const appsTab = {
        action: (
            // Await adds no boundary for a null fallback; without this the
            // whole page would wait.
            <Suspense fallback={null}>
                <Await promise={apps}>
                    {(listed) => (listed?.length ? <SubmitAppButton /> : null)}
                </Await>
            </Suspense>
        ),
        content: (
            <Await
                promise={apps}
                fallback={
                    <MyApps
                        apps={undefined}
                        githubConnected={githubConnected}
                        onRetry={retryApps}
                    />
                }
            >
                {(listed) => (
                    <MyApps
                        apps={listed}
                        githubConnected={githubConnected}
                        onRetry={retryApps}
                    />
                )}
            </Await>
        ),
    };
    return (
        // Without the profile, Agents and Models show its error; the Apps tab
        // doesn't need it.
        <Deployments
            canPublish={details && (details.communityEndpointsAllowed ?? null)}
            onProfileRetry={retry}
            appsTab={appsTab}
        />
    );
}
