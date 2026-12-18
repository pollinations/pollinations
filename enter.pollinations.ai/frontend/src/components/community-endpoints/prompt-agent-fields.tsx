import { Field, InfoTip, InlineLink, Textarea } from "@pollinations/ui";
import { AuthAccessItem } from "@pollinations/ui/auth";
import type { AgentMcpServer } from "@shared/my-mcp.ts";
import { AGENT_MCP_SERVER_IDS, MCP_SERVERS } from "@shared/registry/mcp.ts";
import { useEffect, useState } from "react";
import { config } from "../../config.ts";
import {
    loadMyMcpServers,
    type MyMcpServer,
} from "../account/my-mcp-servers.tsx";
import { BaseModelInput } from "./base-model-input.tsx";
import { ModelFormRow } from "./model-form-row.tsx";
import type { AgentFormState } from "./types.ts";

type PromptAgentFieldsProps = {
    form: AgentFormState;
    disabled: boolean;
    onChange: (
        key: keyof AgentFormState,
        value: string | AgentFormState["mcpServers"],
    ) => void;
};

export function PromptAgentFields({
    form,
    disabled,
    onChange,
}: PromptAgentFieldsProps) {
    return (
        <div className="space-y-3">
            <ModelFormRow
                label="Base model"
                help="Pick a Pollinations text model or type any model ID. Accepted inputs are inherited from this model."
            >
                <BaseModelInput
                    value={form.baseModel}
                    disabled={disabled}
                    onChange={(value) => onChange("baseModel", value)}
                />
            </ModelFormRow>
            <ModelFormRow
                label="System prompt"
                help="The agent’s instructions, sent as the system message on every call. Public instructions are not secret. Users may infer or extract these instructions. Do not include credentials, personal data, or confidential information."
            >
                <Field.Textarea asChild>
                    <Textarea
                        name="prompt-agent-system-prompt"
                        value={form.systemPrompt}
                        placeholder="You are a helpful assistant that…"
                        maxLength={8000}
                        disabled={disabled}
                        onChange={(e) =>
                            onChange("systemPrompt", e.target.value)
                        }
                    />
                </Field.Textarea>
            </ModelFormRow>
        </div>
    );
}

export function PromptAgentTools({
    form,
    disabled,
    onChange,
}: PromptAgentFieldsProps) {
    const [myServers, setMyServers] = useState<MyMcpServer[]>([]);
    useEffect(() => {
        // Without saved servers the hosted list is the whole choice.
        loadMyMcpServers().then(setMyServers, () => undefined);
    }, []);
    // A selected server that was since deleted stays listed so it can be unticked.
    const myUrls = new Map(
        myServers.map(({ name, url }) => [`my/${name}`, url]),
    );
    const myIds = [
        ...new Set([
            ...myUrls.keys(),
            ...form.mcpServers.filter((id) => id.startsWith("my/")),
        ]),
    ] as `my/${string}`[];
    const toggle = (id: AgentMcpServer, selected: boolean) =>
        onChange(
            "mcpServers",
            selected
                ? [...form.mcpServers, id]
                : form.mcpServers.filter((server) => server !== id),
        );
    return (
        <div className="space-y-3">
            <div className="flex items-center">
                <p className="font-body text-sm font-semibold leading-5 text-theme-text-strong">
                    Tools
                </p>
                <InfoTip
                    text="Selected tools are available to this agent. Some may spend from the balance or need a connected account."
                    label="Tools information"
                />
            </div>
            <ul
                className="grid gap-x-4 gap-y-3"
                style={{
                    gridTemplateColumns:
                        "repeat(auto-fit, minmax(min(100%, 16rem), 1fr))",
                }}
            >
                {MCP_SERVERS.filter((server) =>
                    AGENT_MCP_SERVER_IDS.includes(server.id),
                ).map((server) => (
                    <AuthAccessItem
                        key={server.id}
                        checked={form.mcpServers.includes(server.id)}
                        disabled={disabled}
                        ariaLabel={`Allow ${server.name} tools`}
                        onChange={(selected) => toggle(server.id, selected)}
                        info={
                            <InfoTip
                                text={server.description}
                                label={`${server.name} MCP information`}
                            />
                        }
                        details={
                            "accountPath" in server && (
                                <InlineLink
                                    href={`${config.baseUrl}${server.accountPath}`}
                                >
                                    Connect apps
                                </InlineLink>
                            )
                        }
                    >
                        {server.name} MCP
                    </AuthAccessItem>
                ))}
                {myIds.map((id) => {
                    const url = myUrls.get(id);
                    return (
                        <AuthAccessItem
                            key={id}
                            checked={form.mcpServers.includes(id)}
                            disabled={disabled}
                            ariaLabel={`Allow ${id} tools`}
                            onChange={(selected) => toggle(id, selected)}
                            info={
                                <InfoTip
                                    text={
                                        url
                                            ? `Your saved server at ${url}. Private agents only.`
                                            : "This server was deleted. Untick it to remove it."
                                    }
                                    label={`${id} MCP information`}
                                />
                            }
                        >
                            {id}
                        </AuthAccessItem>
                    );
                })}
            </ul>
        </div>
    );
}
