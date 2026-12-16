import { UpstreamError } from "@shared/error.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
    type FalQueueJobOptions,
    runFalQueueJob,
} from "../../src/utils/falQueue.ts";

const SUBMISSION = {
    status_url: "https://queue.fal.run/jobs/1/status",
    response_url: "https://queue.fal.run/jobs/1",
};

function runJob(overrides: Partial<FalQueueJobOptions> = {}) {
    return runFalQueueJob({
        endpoint: "https://queue.fal.run/model",
        body: { prompt: "cube" },
        headers: { Authorization: "Key test" },
        label: "Test",
        ...overrides,
    });
}

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe("runFalQueueJob", () => {
    it("submits once, polls, and returns the result", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(SUBMISSION))
            .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
            .mockResolvedValueOnce(Response.json({ ok: true }));

        const response = await runJob();
        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
            "https://queue.fal.run/model",
            SUBMISSION.status_url,
            SUBMISSION.response_url,
        ]);
    });

    it("keeps polling while the job is queued", async () => {
        vi.useFakeTimers();
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(SUBMISSION))
            .mockResolvedValueOnce(Response.json({ status: "IN_QUEUE" }))
            .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
            .mockResolvedValueOnce(Response.json({ ok: true }));

        const promise = runJob({ pollMs: 1_000 });
        await vi.advanceTimersByTimeAsync(1_000);
        await promise;
        expect(fetchSpy).toHaveBeenCalledTimes(4);
    });

    it("throws 502 when the job fails", async () => {
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(SUBMISSION))
            .mockResolvedValueOnce(
                Response.json({ status: "FAILED", error: "boom" }),
            );
        await expect(runJob()).rejects.toMatchObject({
            status: 502,
            message: "boom",
        });
    });

    it("rejects a submission without job URLs", async () => {
        vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
            Response.json({ status_url: "" }),
        );
        const error = await runJob().catch((error) => error);
        expect(error).toBeInstanceOf(UpstreamError);
        expect(error).toMatchObject({ status: 502 });
    });

    it("rejects an unknown status", async () => {
        vi.spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(SUBMISSION))
            .mockResolvedValueOnce(Response.json({ status: "WEIRD" }));
        const error = await runJob().catch((error) => error);
        expect(error).toMatchObject({ status: 502 });
    });

    it("never retries the paid submission", async () => {
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValue(new Response("nope", { status: 500 }));
        await expect(runJob({ retryReads: true })).rejects.toBeInstanceOf(
            UpstreamError,
        );
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("retries a failed status read", async () => {
        vi.useFakeTimers();
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(SUBMISSION))
            .mockResolvedValueOnce(new Response("flaky", { status: 500 }))
            .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
            .mockResolvedValueOnce(Response.json({ ok: true }));

        const promise = runJob({ retryReads: true });
        await vi.advanceTimersByTimeAsync(3_000);
        const response = await promise;
        await expect(response.json()).resolves.toEqual({ ok: true });
        expect(fetchSpy).toHaveBeenCalledTimes(4);
    });

    it("throws 504 when the deadline has passed", async () => {
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        await expect(
            runJob({ deadline: Date.now() - 1 }),
        ).rejects.toMatchObject({ status: 504 });
        expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("waits initialDelayMs before the first poll", async () => {
        vi.useFakeTimers();
        const fetchSpy = vi
            .spyOn(globalThis, "fetch")
            .mockResolvedValueOnce(Response.json(SUBMISSION))
            .mockResolvedValueOnce(Response.json({ status: "COMPLETED" }))
            .mockResolvedValueOnce(Response.json({ ok: true }));

        const promise = runJob({ initialDelayMs: 5_000 });
        await vi.advanceTimersByTimeAsync(4_999);
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await promise;
        expect(fetchSpy).toHaveBeenCalledTimes(3);
    });
});
