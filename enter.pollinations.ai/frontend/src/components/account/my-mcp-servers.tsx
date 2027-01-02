import {
    Alert,
    Button,
    InlineLink,
    Input,
    Section,
    Surface,
    Text,
} from "@pollinations/ui";
import { MY_MCP_TOOL_CALL } from "@shared/registry/mcp.ts";
import { type FormEvent, useCallback, useEffect, useState } from "react";
import { accountClient } from "../../api.ts";
import { readError } from "../community-endpoints/types.ts";
import { CardLoading, LoadError } from "../layout/dashboard-loading.tsx";

export type MyMcpServer = {
    name: string;
    url: string;
    headerName: string | null;
    mcpUrl: string;
};

const EMPTY_FORM = { name: "", url: "", headerName: "", headerValue: "" };

export async function loadMyMcpServers(): Promise<MyMcpServer[]> {
    const response = await accountClient["mcp-servers"].$get();
    if (!response.ok) throw new Error(await readError(response));
    return ((await response.json()) as { data: MyMcpServer[] }).data;
}

export function MyMcpServers() {
    const [servers, setServers] = useState<MyMcpServer[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [form, setForm] = useState(EMPTY_FORM);
    const [pending, setPending] = useState<string | null>(null);
    const [actionError, setActionError] = useState<string | null>(null);
    const [saved, setSaved] = useState<string | null>(null);

    const load = useCallback(
        () =>
            loadMyMcpServers()
                .then((data) => {
                    setServers(data);
                    setLoadError(null);
                })
                .catch((error: Error) => setLoadError(error.message))
                .finally(() => setLoading(false)),
        [],
    );
    useEffect(() => {
        void load();
    }, [load]);

    async function save(event: FormEvent) {
        event.preventDefault();
        setPending("save");
        setActionError(null);
        setSaved(null);
        try {
            const response = await accountClient["mcp-servers"].$post({
                json: {
                    name: form.name.trim(),
                    url: form.url.trim(),
                    ...((form.headerName.trim() || form.headerValue) && {
                        header: {
                            name: form.headerName.trim(),
                            value: form.headerValue,
                        },
                    }),
                },
            });
            if (!response.ok) throw new Error(await readError(response));
            const { name, tools } = (await response.json()) as {
                name: string;
                tools: { name: string }[];
            };
            setSaved(
                `Saved my/${name} with ${tools.length} tools: ${tools
                    .map((tool) => tool.name)
                    .join(", ")}`,
            );
            setForm(EMPTY_FORM);
            await load();
        } catch (error) {
            setActionError(
                error instanceof Error ? error.message : "Could not save.",
            );
        } finally {
            setPending(null);
        }
    }

    async function remove(name: string) {
        setPending(name);
        setActionError(null);
        try {
            const response = await accountClient["mcp-servers"][
                ":name"
            ].$delete({ param: { name } });
            if (!response.ok) throw new Error(await readError(response));
            setServers((current) => current.filter((s) => s.name !== name));
        } catch (error) {
            setActionError(
                error instanceof Error ? error.message : "Could not delete.",
            );
        } finally {
            setPending(null);
        }
    }

    const field = (key: keyof typeof EMPTY_FORM) => ({
        value: form[key],
        disabled: pending !== null,
        onChange: (event: { currentTarget: HTMLInputElement }) => {
            const { value } = event.currentTarget;
            setForm((current) => ({ ...current, [key]: value }));
        },
    });

    return (
        <Section title="My MCP servers">
            {actionError && <Alert intent="danger">{actionError}</Alert>}
            {saved && <Alert>{saved}</Alert>}
            {loadError && (
                <LoadError onRetry={load} paths={["/account/mcp-servers"]}>
                    {loadError}
                </LoadError>
            )}
            {loading ? (
                <CardLoading className="h-24" />
            ) : (
                <div className="flex flex-col gap-2">
                    {servers.map((server) => (
                        <Surface
                            key={server.name}
                            className="flex items-center justify-between gap-3 p-4"
                        >
                            <div className="min-w-0">
                                <Text tone="strong" weight="semibold">
                                    my/{server.name}
                                </Text>
                                <Text
                                    size="sm"
                                    tone="muted"
                                    className="truncate"
                                >
                                    {server.url}
                                    {server.headerName &&
                                        ` · sends ${server.headerName}`}
                                </Text>
                                <Text
                                    size="sm"
                                    tone="muted"
                                    className="truncate"
                                >
                                    {server.mcpUrl}
                                </Text>
                            </div>
                            <Button
                                type="button"
                                size="sm"
                                intent="danger"
                                disabled={pending !== null}
                                aria-label={`Delete my/${server.name}`}
                                onClick={() => void remove(server.name)}
                            >
                                {pending === server.name
                                    ? "Deleting..."
                                    : "Delete"}
                            </Button>
                        </Surface>
                    ))}
                </div>
            )}
            <form className="grid gap-2 sm:grid-cols-2" onSubmit={save}>
                <Input
                    placeholder="Name, e.g. docs"
                    aria-label="Server name"
                    required
                    {...field("name")}
                />
                <Input
                    type="url"
                    placeholder="https://example.com/mcp"
                    aria-label="Server URL"
                    required
                    {...field("url")}
                />
                <Input
                    placeholder="Header name, e.g. Authorization (optional)"
                    aria-label="Header name"
                    autoComplete="off"
                    {...field("headerName")}
                />
                <Input
                    type="password"
                    placeholder="Header value (optional)"
                    aria-label="Header value"
                    autoComplete="off"
                    {...field("headerValue")}
                />
                <Button
                    type="submit"
                    size="sm"
                    disabled={pending !== null}
                    className="sm:col-span-2 sm:justify-self-start"
                >
                    {pending === "save" ? "Checking server..." : "Save server"}
                </Button>
            </form>
            <Text size="sm" tone="muted">
                Add a remote MCP server (Streamable HTTP) to use its tools in
                your private agents, or at its Pollinations URL with your own
                keys. Saving checks that it lists its tools. The header value is
                stored encrypted and only sent to that server. Each tool call
                costs ${MY_MCP_TOOL_CALL.price}.{" "}
                <InlineLink href="https://modelcontextprotocol.io/docs/learn/server-concepts">
                    About MCP servers
                </InlineLink>
            </Text>
        </Section>
    );
}
