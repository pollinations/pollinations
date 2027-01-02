export type McpFixedTool = {
    name: string;
    description: string;
    inputSchema: {
        type: "object";
        properties?: Record<string, { type: string; description?: string }>;
        required?: readonly string[];
        additionalProperties?: boolean;
    };
};

export const COMPUTER_BASH_DESCRIPTION = `Run a bash command on your private, persistent computer. Files survive between runs, except /tmp, which is emptied after every call. cwd defaults to /workspace and is created if missing; keep one folder per project.

Available: coreutils, grep, sed, awk, jq, xan (CSV), file, html-to-markdown, tar, find, xargs, diff, curl, git. Not available: Node, Python, package managers; use the javascript tool to run JavaScript. This is an emulated bash, not Linux: run \`<command> --help\` to check supported flags. curl and git clone reach any public URL.

Write a file by passing its content in \`stdin\` and running \`cat > path\`; stdin is used as-is, no quoting.

The bundled jq has no --arg, --argjson or --rawfile: read shell variables with \`env.NAME\` instead. In jq, write a literal parenthesis in a regex as \`[(]\`, not \`\\\\(\`, and bind function arguments with \`def f(a): a as $a | ...\`, because \`def f($a)\` binds them wrongly.

Send files out with \`assets publish <path>\`, which copies one file to media storage and prints two lines: an unlisted URL, then \`expiresAt: <ISO time>\` (files last 30 days; tar a folder first). To capture only the URL, pipe to \`head -n 1\`.

Output is stdout and stderr, truncated at 64 KB; a non-zero exit is an error.`;

export const COMPUTER_JAVASCRIPT_DESCRIPTION = `Run JavaScript on your private, persistent computer. \`code\` is an ES module that default-exports a function, run in a fresh isolate:

export default async () => { const fs = await import("node:fs/promises"); console.log("hi"); return { ok: true }; }

The function is called, console.log inside it prints to stdout, and its return value is printed as JSON. Code outside the function runs while the module loads, where console output is lost and fetch, timers and file access throw, so keep only imports and constants there.

Read and write your files with node:fs/promises (async API only), using absolute paths: cwd does not apply to them. Relative imports load modules from cwd, which defaults to /workspace. Files survive between runs, except /tmp, which is emptied after every call. fetch reaches any public URL. There are no npm packages: only node:fs, node:fs/promises and your own files can be imported.

Output is stdout, stderr and the return value, truncated at 64 KB; a thrown error is an error.`;

export const COMPUTER_PARAMETER_DESCRIPTIONS = {
    bash: {
        command: "The bash command to run.",
        stdin: "Text fed to the command's standard input.",
        cwd: "Absolute working directory.",
    },
    javascript: {
        code: "The ES module source to run.",
        cwd: "Absolute working directory.",
    },
} as const;

export const COMPOSIO_TOOL_NAMES = [
    "COMPOSIO_SEARCH_TOOLS",
    "COMPOSIO_GET_TOOL_SCHEMAS",
    "COMPOSIO_MANAGE_CONNECTIONS",
    "COMPOSIO_MULTI_EXECUTE_TOOL",
] as const;

const COMPOSIO_TOOL_DESCRIPTIONS: Record<
    (typeof COMPOSIO_TOOL_NAMES)[number],
    string
> = {
    COMPOSIO_SEARCH_TOOLS:
        "Search Composio's toolkit catalog for tools that can accomplish a task.",
    COMPOSIO_GET_TOOL_SCHEMAS:
        "Get the input schemas for connected-app tools before executing them.",
    COMPOSIO_MANAGE_CONNECTIONS:
        "List, connect, and manage the user's connected accounts.",
    COMPOSIO_MULTI_EXECUTE_TOOL:
        "Execute one or more connected-app tools with the supplied arguments.",
};

export const COMPUTER_FIXED_TOOLS = [
    {
        name: "bash",
        description: COMPUTER_BASH_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                command: {
                    type: "string",
                    description: COMPUTER_PARAMETER_DESCRIPTIONS.bash.command,
                },
                stdin: {
                    type: "string",
                    description: COMPUTER_PARAMETER_DESCRIPTIONS.bash.stdin,
                },
                cwd: {
                    type: "string",
                    description: COMPUTER_PARAMETER_DESCRIPTIONS.bash.cwd,
                },
            },
            required: ["command"],
        },
    },
    {
        name: "javascript",
        description: COMPUTER_JAVASCRIPT_DESCRIPTION,
        inputSchema: {
            type: "object",
            properties: {
                code: {
                    type: "string",
                    description:
                        COMPUTER_PARAMETER_DESCRIPTIONS.javascript.code,
                },
                cwd: {
                    type: "string",
                    description: COMPUTER_PARAMETER_DESCRIPTIONS.javascript.cwd,
                },
            },
            required: ["code"],
        },
    },
] as const satisfies readonly McpFixedTool[];

export const COMPOSIO_FIXED_TOOLS = COMPOSIO_TOOL_NAMES.map((name) => ({
    name,
    description: COMPOSIO_TOOL_DESCRIPTIONS[name],
    // The router validates arguments per tool on the server.
    inputSchema: { type: "object", additionalProperties: true },
})) satisfies McpFixedTool[];
