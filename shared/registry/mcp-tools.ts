// Tool definitions for MCP servers whose tools/list needs a signed-in user.
// Gen's public catalog cannot call those servers as a user, so it reads the
// same fixed definitions here. Keep them in sync with the servers:
// - composio: COMPOSIO_ROUTER_TOOLS in ./mcp.ts, schemas from Composio's meta-tools
// - computer: apps/mcp/computer/src/server.ts

export type McpToolDefinition = {
    name: string;
    description?: string;
    inputSchema: Record<string, unknown>;
};

const COMPOSIO_TOOLS: McpToolDefinition[] = [
    {
        name: "COMPOSIO_SEARCH_TOOLS",
        description:
            "Find the right tools across connected apps for a task and return them with an execution plan, connection status, and session_id.",
        inputSchema: {
            type: "object",
            properties: {
                queries: {
                    type: "array",
                    description:
                        "Structured English search queries to process in parallel. Split independent app/API actions into separate queries, including hidden prerequisites. Each query returns 4-6 tools.",
                    items: {
                        type: "object",
                        properties: {
                            use_case: {
                                type: "string",
                                description:
                                    "Provide a normalized English description of the complete use case to enable precise planning. Focus on the specific action and intended outcome. Include any specific apps if mentioned by user in each use_case. Do NOT include personal identifiers (names, emails, IDs) here — put those in known_fields.",
                                examples: [
                                    "send an email to someone",
                                    "search issues with label in jira toolkit",
                                    "put issue details in a google sheet",
                                    "post a formatted message to slack channel",
                                ],
                                title: "Use Case",
                                maxLength: 1024,
                            },
                            known_fields: {
                                type: "string",
                                description:
                                    "Provide known workflow inputs as a single English string of comma-separated key:value pairs (not an array). Keep 1-2 short, structured items - stable identifiers, names, emails, or settings only. Omit if not relevant. No free-form or long text (messages, notes, descriptions).",
                                examples: [
                                    "channel_name:pod-sdk",
                                    "channel_id:123",
                                    "invitee_names:John,Maria, timezone:Asia/Kolkata",
                                ],
                            },
                        },
                        required: ["use_case"],
                        title: "Queries",
                    },
                    minItems: 1,
                },
                session: {
                    type: "object",
                    description:
                        'Session context for correlating meta tool calls within a workflow. Always pass this parameter. Use {generate_id: true} for new workflows or {id: "EXISTING_ID"} to continue existing workflows.',
                    properties: {
                        id: {
                            type: "string",
                            description:
                                "Existing session identifier for the current workflow to reuse across calls.",
                            title: "Session ID",
                        },
                        generate_id: {
                            type: "boolean",
                            description:
                                "Set to true for the first search call of a new usecase/workflow to generate a new session ID. When user pivots to a different task, set this true. If omitted or false with an existing session.id, the provided session ID will be reused.",
                            title: "Generate ID",
                        },
                    },
                },
                model: {
                    type: "string",
                    description:
                        "Client LLM model name (recommended). Used to optimize planning/search behavior. Ignored if omitted or invalid.",
                    examples: ["gpt-5.2", "claude-4.5-sonnet"],
                    title: "Model",
                },
                search_strategy: {
                    type: "string",
                    enum: ["auto", "tool_search"],
                    default: "auto",
                    description:
                        "Search path to use. Use auto normally. If the returned plan does not match the current request or an expected tool is missing, retry with tool_search to bypass cached plans and run direct tool search.",
                    title: "Search Strategy",
                },
            },
            required: ["queries"],
            title: "SearchToolsRequest",
        },
    },
    {
        name: "COMPOSIO_GET_TOOL_SCHEMAS",
        description:
            "Retrieve input schemas for Composio tools by slug. Only pass tool slugs returned by COMPOSIO_SEARCH_TOOLS.",
        inputSchema: {
            type: "object",
            properties: {
                tool_slugs: {
                    type: "array",
                    description:
                        "Array of tool slugs to retrieve schemas for. Pass valid tool slugs; never invent.",
                    examples: [["GMAIL_SEND_EMAIL", "SLACK_SEND_MESSAGE"]],
                    items: { type: "string", minLength: 1 },
                    title: "Tool Slugs",
                },
                include: {
                    type: "array",
                    description:
                        'Schema fields to include. Defaults to ["input_schema"]. Include "output_schema" when calling tools in the workbench to validate response structure.',
                    items: {
                        type: "string",
                        enum: ["input_schema", "output_schema"],
                    },
                    default: ["input_schema"],
                    examples: [
                        ["input_schema"],
                        ["input_schema", "output_schema"],
                    ],
                },
                session_id: {
                    type: "string",
                    description:
                        "Pass the session_id if you received one from a prior COMPOSIO_SEARCH_TOOLS call.",
                    title: "Session ID",
                },
            },
            required: ["tool_slugs"],
            title: "GetToolSchemasRequest",
        },
    },
    {
        name: "COMPOSIO_MANAGE_CONNECTIONS",
        description:
            "Check connection status for toolkits and return a branded authentication link when a user needs to connect an app.",
        inputSchema: {
            type: "object",
            properties: {
                toolkits: {
                    type: "array",
                    description:
                        "Toolkit slugs to check or connect. Must be valid toolkit slugs; never invent. Missing connections initiate auth. Examples: ['gmail', 'github', 'slack', 'googlesheets', 'outlook'].",
                    items: { type: "string" },
                    title: "Toolkits",
                },
                reinitiate_all: {
                    type: "boolean",
                    default: false,
                    description:
                        "Force reconnection for all listed toolkits, even if active connections already exist. Use when credentials may be stale, you need fresh credentials/settings, or you are troubleshooting connection issues. This replaces existing active connections with new auth-link flows. Default false.",
                    title: "Reinitiate All",
                },
                session_id: {
                    type: "string",
                    description:
                        "Pass the session_id if you received one from a prior COMPOSIO_SEARCH_TOOLS call.",
                    title: "Session ID",
                },
            },
            required: ["toolkits"],
            title: "ManageConnectionsRequest",
        },
    },
    {
        name: "COMPOSIO_MULTI_EXECUTE_TOOL",
        description:
            "Execute up to 50 independent tools discovered through COMPOSIO_SEARCH_TOOLS in parallel.",
        inputSchema: {
            type: "object",
            properties: {
                tools: {
                    type: "array",
                    description:
                        "List of logically independent tools to execute in parallel.",
                    items: {
                        type: "object",
                        properties: {
                            tool_slug: {
                                type: "string",
                                description:
                                    "The slug of the tool to execute — must be a valid tool slug; never invent.",
                                examples: [
                                    "GMAIL_SEND_EMAIL",
                                    "SLACK_SEND_MESSAGE",
                                    "GITHUB_CREATE_AN_ISSUE",
                                ],
                                minLength: 1,
                                title: "Tool Slug",
                            },
                            arguments: {
                                type: "object",
                                additionalProperties: true,
                                description:
                                    "The arguments to pass to the tool. Use exact field names and types; do not diverge from the tool's argument schema.",
                                examples: [
                                    {
                                        body: "This is a test",
                                        subject: "Hello",
                                        to: "test@gmail.com",
                                    },
                                    {
                                        channel: "#general",
                                        text: "Hello from Composio!",
                                    },
                                    {
                                        body: "Description of the issue",
                                        labels: ["bug"],
                                        title: "Bug Report",
                                    },
                                ],
                                title: "Arguments",
                            },
                        },
                        required: ["tool_slug", "arguments"],
                        title: "MultiExecuteToolItem",
                    },
                    maxItems: 50,
                    minItems: 1,
                    title: "Tools",
                },
                thought: {
                    type: "string",
                    description:
                        "One-sentence, concise, high-level rationale (no step-by-step).",
                    title: "Thought",
                },
                sync_response_to_workbench: {
                    type: "boolean",
                    description:
                        "Predictively set true when the response may be large or needed for later scripting. Saves the full response to the workbench while returning an inline preview. If the result is small, keep it inline. Default false.",
                    title: "Sync Response To Workbench",
                },
                current_step: {
                    type: "string",
                    description:
                        "Short enum for current step of the workflow execution. Eg FETCHING_EMAILS, GENERATING_REPLIES. Always include to keep execution aligned with the workflow.",
                    title: "Current Step",
                },
                current_step_metric: {
                    type: "string",
                    description:
                        'Progress metrics for the current step - use to track how far execution has advanced. Format as a string "done/total units" - example "10/100 emails", "0/n messages", "3/10 pages".',
                    title: "Current Step Metric",
                },
                session_id: {
                    type: "string",
                    description:
                        "Pass the session_id if you received one from a prior COMPOSIO_SEARCH_TOOLS call.",
                    title: "Session ID",
                },
            },
            required: ["tools", "sync_response_to_workbench"],
            title: "MultiExecuteToolRequest",
        },
    },
];

const BASH_DESCRIPTION = `Run a bash command on your private, persistent computer. Files survive between runs, except /tmp, which is emptied after every call. cwd defaults to /workspace and is created if missing; keep one folder per project.

Available: coreutils, grep, sed, awk, jq, xan (CSV), file, html-to-markdown, tar, find, xargs, diff, curl, git. Not available: Node, Python, package managers; use the javascript tool to run JavaScript. This is an emulated bash, not Linux: run \`<command> --help\` to check supported flags. curl and git clone reach any public URL.

Write a file by passing its content in \`stdin\` and running \`cat > path\`; stdin is used as-is, no quoting.

The bundled jq has no --arg, --argjson or --rawfile: read shell variables with \`env.NAME\` instead. In jq, write a literal parenthesis in a regex as \`[(]\`, not \`\\\\(\`, and bind function arguments with \`def f(a): a as $a | ...\`, because \`def f($a)\` binds them wrongly.

Send files out with \`assets publish <path>\`, which copies one file to media storage and prints two lines: an unlisted URL, then \`expiresAt: <ISO time>\` (files last 30 days; tar a folder first). To capture only the URL, pipe to \`head -n 1\`.

Output is stdout and stderr, truncated at 64 KB; a non-zero exit is an error.`;

const JAVASCRIPT_DESCRIPTION = `Run JavaScript on your private, persistent computer. \`code\` is an ES module that default-exports a function, run in a fresh isolate:

export default async () => { const fs = await import("node:fs/promises"); console.log("hi"); return { ok: true }; }

The function is called, console.log inside it prints to stdout, and its return value is printed as JSON. Code outside the function runs while the module loads, where console output is lost and fetch, timers and file access throw, so keep only imports and constants there.

Read and write your files with node:fs/promises (async API only), using absolute paths: cwd does not apply to them. Relative imports load modules from cwd, which defaults to /workspace. Files survive between calls, except /tmp, which is emptied after every call. fetch reaches any public URL. There are no npm packages: only node:fs, node:fs/promises and your own files can be imported.

Output is stdout, stderr and the return value, truncated at 64 KB; a thrown error is an error.`;

const COMPUTER_TOOLS: McpToolDefinition[] = [
    {
        name: "bash",
        description: BASH_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                command: {
                    type: "string",
                    description: "The bash command to run.",
                },
                stdin: {
                    type: "string",
                    description: "Text fed to the command's standard input.",
                },
                cwd: {
                    type: "string",
                    description: "Absolute working directory.",
                },
            },
            required: ["command"],
            additionalProperties: false,
        },
    },
    {
        name: "javascript",
        description: JAVASCRIPT_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                code: {
                    type: "string",
                    description: "The ES module source to run.",
                },
                cwd: {
                    type: "string",
                    description: "Absolute working directory.",
                },
            },
            required: ["code"],
            additionalProperties: false,
        },
    },
];

export const FIXED_MCP_TOOLS: Readonly<
    Record<string, readonly McpToolDefinition[]>
> = {
    composio: COMPOSIO_TOOLS,
    computer: COMPUTER_TOOLS,
};
