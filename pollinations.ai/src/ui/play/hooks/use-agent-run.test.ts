import { describe, expect, it } from "vitest";
import { agentAttachmentFiles, agentQueueMedia } from "./use-agent-run";
import { recordingInProgress } from "./use-playground-recording";

const file = (name: string) => new File(["x"], name);

describe("agentQueueMedia", () => {
    it("queues an agent's audio and video, never its images", () => {
        expect(agentQueueMedia(true, ["image", "audio", "video"], [])).toEqual([
            "video",
            "audio",
        ]);
        expect(agentQueueMedia(true, ["image"], [])).toEqual([]);
    });

    it("leaves a video model's references as they are", () => {
        expect(agentQueueMedia(false, [], ["image", "audio"])).toEqual([
            "image",
            "audio",
        ]);
    });
});

describe("agentAttachmentFiles", () => {
    it("sends images first, then queued files of the queued kinds", () => {
        const [image, audio, video] = [
            file("a.png"),
            file("b.mp3"),
            file("c.mp4"),
        ];
        const queue = [
            { id: "1", media: "audio" as const, file: audio },
            { id: "2", media: "video" as const, file: video },
        ];
        expect(
            agentAttachmentFiles(["image", "audio"], ["audio"], [image], queue),
        ).toEqual([image, audio]);
        // An agent that takes no images sends only the queue.
        expect(
            agentAttachmentFiles(["audio"], ["audio"], [image], queue),
        ).toEqual([audio]);
    });
});

describe("recordingInProgress", () => {
    it("is busy while either recorder captures", () => {
        expect(recordingInProgress(false, false)).toBe(false);
        expect(recordingInProgress(true, false)).toBe(true);
        expect(recordingInProgress(false, true)).toBe(true);
    });
});
