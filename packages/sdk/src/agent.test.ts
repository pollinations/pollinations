import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const sdkDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
const agentTypesPath = join(sdkDirectory, "src", "agent.ts");

function typecheck(source: string) {
    const virtualPath = join(sdkDirectory, "__agent_example.ts");
    const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        esModuleInterop: true,
        types: [],
    };
    const host = ts.createCompilerHost(options);
    const getSourceFile = host.getSourceFile.bind(host);
    host.getCurrentDirectory = () => sdkDirectory;
    host.fileExists = (fileName) =>
        fileName === virtualPath || ts.sys.fileExists(fileName);
    host.readFile = (fileName) =>
        fileName === virtualPath ? source : ts.sys.readFile(fileName);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) =>
        fileName === virtualPath
            ? ts.createSourceFile(fileName, source, languageVersion, true)
            : getSourceFile(fileName, languageVersion, onError, shouldCreate);
    const program = ts.createProgram(
        [agentTypesPath, virtualPath],
        options,
        host,
    );
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => {
        const message = ts.flattenDiagnosticMessageText(
            diagnostic.messageText,
            "\n",
        );
        if (!diagnostic.file || diagnostic.start === undefined) return message;
        const { line } = diagnostic.file.getLineAndCharacterOfPosition(
            diagnostic.start,
        );
        return `${diagnostic.file.fileName}:${line + 1}: ${message}`;
    });
}

describe("code agent types", () => {
    it("publishes the agent callback contract", () => {
        const pkg = JSON.parse(
            readFileSync(join(sdkDirectory, "package.json"), "utf8"),
        ) as { exports?: Record<string, unknown> };
        expect(pkg.exports?.["./agent"]).toEqual({
            types: "./dist/agent.d.ts",
            import: "./dist/agent.js",
            require: "./dist/agent.cjs",
        });
    });

    it("type-checks an example agent using the published contract", () => {
        const diagnostics = typecheck(`
import { stepCountIs } from "ai";
import type { CodeAgent } from "./src/agent.js";

const agent: CodeAgent = async ({
    request,
    model,
    respond,
    mcp,
    pollinations,
}) => {
    const tools = await mcp.tools("pollinations");
    const listed = await mcp.listTools("pollinations");
    const schema = listed[0]?.inputSchema;
    await mcp("pollinations", "search", { query: request.url });
    await pollinations("/v1/models");

    if (!schema) {
        return Response.json({ error: "No MCP tools" }, { status: 503 });
    }
    return respond({
        model: model("openai-fast"),
        instructions: "Answer the user, using tools when needed.",
        tools,
        stopWhen: stepCountIs(4),
    });
};

export default agent;
`);
        expect(diagnostics).toEqual([]);
    }, 30_000);

    it("rejects invalid respond settings", () => {
        const diagnostics = typecheck(`
import type { CodeAgent } from "./src/agent.js";

const agent: CodeAgent = ({ model, respond }) =>
    respond({
        model: model("openai-fast"),
        notASetting: true,
    });

export default agent;
`);
        expect(diagnostics.join("\n")).toContain("notASetting");
    }, 30_000);
});
