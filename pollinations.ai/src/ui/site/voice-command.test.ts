import { describe, expect, it } from "vitest";
import { matchVoiceCommand } from "./voice-command";

describe("matchVoiceCommand", () => {
    it("matches the main site pages in English", () => {
        expect(matchVoiceCommand("Go home")).toEqual({
            kind: "route",
            to: "/",
        });
        expect(matchVoiceCommand("Open the playground")).toEqual({
            kind: "route",
            to: "/play",
        });
        expect(matchVoiceCommand("show me the apps")).toEqual({
            kind: "route",
            to: "/apps",
        });
        expect(matchVoiceCommand("community page")).toEqual({
            kind: "route",
            to: "/community",
        });
    });

    it("matches pages and scrolling in Simplified Chinese", () => {
        expect(matchVoiceCommand("打开社区")).toEqual({
            kind: "route",
            to: "/community",
        });
        expect(matchVoiceCommand("回到首页")).toEqual({
            kind: "route",
            to: "/",
        });
        expect(matchVoiceCommand("向下滚动")).toEqual({
            kind: "scroll",
            direction: "down",
        });
        expect(matchVoiceCommand("往上")).toEqual({
            kind: "scroll",
            direction: "up",
        });
    });

    it("opens docs and legal pages", () => {
        expect(matchVoiceCommand("open the API docs")).toEqual({
            kind: "external",
            href: "https://gen.pollinations.ai/docs",
        });
        expect(matchVoiceCommand("文档")).toEqual({
            kind: "external",
            href: "https://gen.pollinations.ai/docs",
        });
        expect(matchVoiceCommand("privacy policy")).toEqual({
            kind: "legal",
            to: "/privacy",
        });
        expect(matchVoiceCommand("服务条款")).toEqual({
            kind: "legal",
            to: "/terms",
        });
    });

    it("answers null when nothing matches", () => {
        expect(matchVoiceCommand("")).toBeNull();
        expect(matchVoiceCommand("banana")).toBeNull();
    });
});
