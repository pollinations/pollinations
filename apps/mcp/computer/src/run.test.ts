import { expect, test } from "vitest";
import { run } from "./server.ts";

type Workspace = Parameters<typeof run>[0];

function workspaceWith(runtimeExec: (source: string) => Promise<unknown>) {
    return {
        fs: {
            mkdir: async () => {},
            rm: async () => {},
        },
        runtime: { exec: runtimeExec },
    } as unknown as Workspace;
}

test("an already-aborted signal does not start a command", async () => {
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    const result = await run(
        workspaceWith(async () => {
            calls += 1;
            return {};
        }),
        "echo hi",
        { cwd: "/workspace" },
        controller.signal,
    );
    expect(calls).toBe(0);
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({
        type: "text",
        text: expect.stringMatching(/cancelled/),
    });
});

test("a failed exec still clears /tmp", async () => {
    let removed = false;
    const workspace = {
        fs: {
            mkdir: async () => {},
            rm: async (path: string) => {
                if (path === "/tmp") removed = true;
            },
        },
        runtime: {
            exec: async () => {
                throw new Error("exec failed");
            },
        },
    } as unknown as Workspace;
    const controller = new AbortController();
    const result = await run(
        workspace,
        "false",
        { cwd: "/workspace" },
        controller.signal,
    );
    expect(removed).toBe(true);
    expect(result.isError).toBe(true);
});

test("an abort after exec starts kills the command", async () => {
    let killed = false;
    let resolveResult!: (value: {
        exitCode: number;
        stdout: string;
        stderr: string;
    }) => void;
    let resultReady!: () => void;
    const ready = new Promise<void>((resolve) => {
        resultReady = resolve;
    });
    const handle = {
        kill: async () => {
            killed = true;
            resolveResult({ exitCode: 0, stdout: "ok", stderr: "" });
        },
        result: () =>
            new Promise((resolve) => {
                resolveResult = resolve;
                resultReady();
            }),
    };
    const controller = new AbortController();
    const pending = run(
        workspaceWith(async () => handle),
        "echo hi",
        { cwd: "/workspace" },
        controller.signal,
    );
    await ready;
    controller.abort();
    const result = await pending;
    expect(killed).toBe(true);
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toBe("ok");
});
