import { describe, expect, it } from "vitest";
import { createComputerMcpServer } from "./server.ts";

type Callback = (
    args: Record<string, unknown>,
    extra: { signal: AbortSignal },
) => Promise<{ isError?: boolean; content: unknown[] }>;

function bashTool(
    server: ReturnType<typeof createComputerMcpServer>,
): Callback {
    const tools = (
        server as unknown as {
            _registeredTools: Record<string, { handler: Callback }>;
        }
    )._registeredTools;
    return tools.bash.handler;
}

function workspace(
    exec: () => Promise<{
        result: () => Promise<{
            exitCode: number;
            stdout: string;
            stderr: string;
        }>;
        kill: () => Promise<void>;
    }>,
    mkdir: () => Promise<void> = async () => undefined,
) {
    return {
        fs: { mkdir, rm: async () => undefined },
        runtime: { exec },
    } as unknown as Parameters<typeof createComputerMcpServer>[0];
}

describe("computer abort handling", () => {
    it("does not start a command aborted while preparing the workspace", async () => {
        const controller = new AbortController();
        let execCalls = 0;
        let onExecCalls = 0;
        const server = createComputerMcpServer(
            workspace(
                async () => {
                    execCalls++;
                    return {
                        result: async () => ({
                            exitCode: 0,
                            stdout: "",
                            stderr: "",
                        }),
                        kill: async () => undefined,
                    };
                },
                async () => controller.abort(),
            ),
            () => {
                onExecCalls++;
            },
        );

        const result = await bashTool(server)(
            { command: "echo hi" },
            { signal: controller.signal },
        );

        expect(result.isError).toBe(true);
        expect(execCalls).toBe(0);
        expect(onExecCalls).toBe(0);
    });

    it("kills a command when the request aborts during runtime.exec", async () => {
        const controller = new AbortController();
        let onExecCalls = 0;
        let killed = false;
        const server = createComputerMcpServer(
            workspace(async () => {
                controller.abort();
                return {
                    result: async () => ({
                        exitCode: 137,
                        stdout: "",
                        stderr: "",
                    }),
                    kill: async () => {
                        killed = true;
                    },
                };
            }),
            () => {
                onExecCalls++;
            },
        );

        await bashTool(server)(
            { command: "echo hi" },
            { signal: controller.signal },
        );

        expect(onExecCalls).toBe(1);
        expect(killed).toBe(true);
    });
});
