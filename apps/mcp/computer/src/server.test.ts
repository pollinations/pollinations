import type { WorkspaceClient } from "@cloudflare/computer";
import { describe, expect, it, vi } from "vitest";
import { run } from "./server.ts";

type ExecResult = { exitCode: number; stdout: string; stderr: string };

const ABORTED = {
    isError: true,
    content: [{ type: "text", text: "Request aborted" }],
};

describe("computer MCP abort handling", () => {
    it("does not start or bill an already-aborted call", async () => {
        const abort = new AbortController();
        abort.abort();
        const mkdir = vi.fn(async () => undefined);
        const rm = vi.fn(async () => undefined);
        const exec = vi.fn();
        const onExec = vi.fn();
        const workspace = {
            fs: { mkdir, rm },
            runtime: { exec },
        } as unknown as WorkspaceClient;

        const result = await run(
            workspace,
            "echo should-not-run",
            { cwd: "/workspace" },
            abort.signal,
            onExec,
        );

        expect(result).toEqual(ABORTED);
        expect(mkdir).not.toHaveBeenCalled();
        expect(exec).not.toHaveBeenCalled();
        expect(onExec).not.toHaveBeenCalled();
    });

    it("does not start or bill a call aborted during workspace preparation", async () => {
        const abort = new AbortController();
        const mkdir = vi.fn(async () => {
            abort.abort();
        });
        const rm = vi.fn(async () => undefined);
        const exec = vi.fn();
        const onExec = vi.fn();
        const workspace = {
            fs: { mkdir, rm },
            runtime: { exec },
        } as unknown as WorkspaceClient;

        const result = await run(
            workspace,
            "echo should-not-run",
            { cwd: "/workspace" },
            abort.signal,
            onExec,
        );

        expect(result).toEqual(ABORTED);
        expect(mkdir).toHaveBeenCalledTimes(1);
        expect(exec).not.toHaveBeenCalled();
        expect(onExec).not.toHaveBeenCalled();
    });

    it("kills and still bills a command whose exec is in flight when aborted", async () => {
        const abort = new AbortController();
        let finish: (value: ExecResult) => void = () => undefined;
        const resultPromise = new Promise<ExecResult>((resolve) => {
            finish = resolve;
        });
        const kill = vi.fn(async () => {
            finish({ exitCode: 137, stdout: "", stderr: "killed" });
        });
        const exec = vi.fn(async () => {
            abort.abort();
            return { kill, result: () => resultPromise };
        });
        const rm = vi.fn(async () => undefined);
        const onExec = vi.fn();
        const workspace = {
            fs: { mkdir: vi.fn(async () => undefined), rm },
            runtime: { exec },
        } as unknown as WorkspaceClient;

        const result = await run(
            workspace,
            "sleep 60",
            { cwd: "/workspace" },
            abort.signal,
            onExec,
        );

        expect(exec).toHaveBeenCalledTimes(1);
        expect(onExec).toHaveBeenCalledTimes(1);
        expect(kill).toHaveBeenCalledTimes(1);
        expect(result.isError).toBe(true);
        expect(rm).toHaveBeenCalledWith("/tmp", { recursive: true });
    });
});
