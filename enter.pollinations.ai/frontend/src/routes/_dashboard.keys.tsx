import { Section } from "@pollinations/ui";
import {
    Await,
    createFileRoute,
    redirect,
    useNavigate,
    useRouter,
} from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import { accountClient } from "../api.ts";
import { readError } from "../components/community-endpoints/types.ts";
import {
    type ApiKey,
    ApiKeyList,
    type ApiKeyManagerProps,
    type ApiKeyUpdateParams,
    type CreateApiKey,
    type CreateApiKeyResponse,
} from "../components/keys";
import {
    LoadError,
    PageLoading,
} from "../components/layout/dashboard-loading.tsx";
import { config } from "../config.ts";
import { createKeyWithPermissions } from "../lib/create-api-key.ts";
import { updateApiKey } from "../lib/update-api-key.ts";

export const Route = createFileRoute("/_dashboard/keys")({
    // Secret is the default tab; App is named in the address.
    validateSearch: (search: Record<string, unknown>): { tab?: "app" } => ({
        tab: search.tab === "app" ? "app" : undefined,
    }),
    beforeLoad: ({ context, location }) => {
        if (!context.user && !context.sessionUnavailable) {
            // Staging renders sign-in in the layout, keeping /keys as the callback.
            if (config.isolatedStaging) return;
            throw redirect({
                to: "/sign-in",
                search: { next: location.href },
            });
        }
        // App keys had their own card, #app-keys.
        if (location.hash === "app-keys") {
            throw redirect({
                to: "/keys",
                search: { tab: "app" },
                replace: true,
            });
        }
    },
    loader: ({ context }) => ({
        apiKeys: context.user
            ? accountClient.keys
                  .$get()
                  .then(async (r) =>
                      r.ok ? ((await r.json()).data as ApiKey[]) : null,
                  )
                  .catch(() => null)
            : Promise.resolve([] as ApiKey[]),
        user: context.user,
    }),
    component: KeysPage,
});

function KeysPage() {
    const router = useRouter();
    const { apiKeys, user } = useDeferredValue(Route.useLoaderData());

    async function refreshKeys(): Promise<ApiKey[] | null | undefined> {
        await router.invalidate({
            filter: (match) => match.routeId === Route.id,
            sync: true,
        });
        // The loader returns this promise without awaiting it.
        return await router.state.matches.find(
            (match) => match.routeId === Route.id,
        )?.loaderData?.apiKeys;
    }

    async function handleCreateApiKey(
        formState: CreateApiKey,
    ): Promise<CreateApiKeyResponse> {
        const created = await createKeyWithPermissions({
            name: formState.name,
            prefix: formState.keyType === "publishable" ? "pk" : "sk",
            expiryDays: formState.expiryDays,
            description: formState.description,
            redirectUris: formState.redirectUris,
            earningsEnabled: formState.earningsEnabled,
            permissions: {
                allowedModels: formState.allowedModels,
                pollenBudget: formState.pollenBudget,
                accountPermissions: formState.accountPermissions,
                questPollenOnly: formState.questPollenOnly,
            },
        });

        // The key is shown only once: hand it over even if the refresh fails.
        void refreshKeys().catch(() => {});
        return {
            id: created.id,
            key: created.key,
            name: created.name,
        } as CreateApiKeyResponse;
    }

    async function handleDeleteApiKey(id: string): Promise<void> {
        const response = await accountClient.keys[":id"].$delete({
            param: { id },
        });
        if (!response.ok) throw new Error(await readError(response));
        await refreshKeys();
    }

    async function handleRotateApiKey(id: string): Promise<string> {
        const response = await accountClient.keys[":id"].rotate.$post({
            param: { id },
        });
        if (!response.ok) throw new Error(await readError(response));
        const { key } = await response.json();
        // The new value is shown only once: hand it over even if the refresh fails.
        void refreshKeys().catch(() => {});
        return key;
    }

    async function handleUpdateApiKey(
        id: string,
        updates: ApiKeyUpdateParams,
    ): Promise<void> {
        await updateApiKey(id, updates);
        await refreshKeys();
    }

    return (
        <Await promise={apiKeys} fallback={<PageLoading titles={["Keys"]} />}>
            {(keys) => (
                <KeysContent
                    key={user?.id}
                    apiKeys={keys}
                    onCreate={handleCreateApiKey}
                    onUpdate={handleUpdateApiKey}
                    onDelete={handleDeleteApiKey}
                    onRotate={handleRotateApiKey}
                    onRefresh={refreshKeys}
                    onRetry={refreshKeys}
                />
            )}
        </Await>
    );
}

function KeysContent({
    apiKeys,
    onRetry,
    ...actions
}: Omit<ApiKeyManagerProps, "apiKeys"> & {
    apiKeys: ApiKey[] | null;
    onRetry: () => Promise<unknown>;
}) {
    const tab = Route.useSearch().tab ?? "secret";
    const navigate = useNavigate({ from: "/keys" });
    const [lastKeys, setLastKeys] = useState(apiKeys);
    // A failed refresh must not unmount the dialog holding a newly created secret.
    if (apiKeys !== null && apiKeys !== lastKeys) setLastKeys(apiKeys);
    const keys = apiKeys ?? lastKeys;

    if (keys === null) {
        return (
            <Section title="Keys">
                <LoadError onRetry={onRetry} paths={["/account/keys"]}>
                    Couldn’t load keys.
                </LoadError>
            </Section>
        );
    }

    return (
        <>
            {apiKeys === null && (
                <LoadError onRetry={onRetry} paths={["/account/keys"]}>
                    Couldn’t refresh keys. Showing the last loaded list.
                </LoadError>
            )}
            <ApiKeyList
                apiKeys={keys}
                tab={tab}
                onTabChange={(next) =>
                    void navigate({
                        search: { tab: next === "secret" ? undefined : next },
                    })
                }
                {...actions}
            />
        </>
    );
}
