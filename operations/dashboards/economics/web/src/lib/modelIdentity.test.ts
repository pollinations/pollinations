import { describe, expect, it } from "vitest";
import { resolveLedgerLabel } from "./modelIdentity";

describe("resolveLedgerLabel", () => {
    it("treats an empty label as a missing cost breakdown", () => {
        expect(resolveLedgerLabel("fireworks", "  ")).toEqual({
            kind: "blank",
        });
    });

    it("joins a reviewed provider label from the registry label table", () => {
        expect(resolveLedgerLabel("azure", "Kontext Pro glbl Images")).toEqual({
            kind: "model",
            model: "kontext",
        });
        expect(resolveLedgerLabel("google", "gemini-3-pro-image")).toEqual({
            kind: "model",
            model: "nanobanana-pro",
        });
    });

    it("keeps a historical model id verbatim even when today's registry aliases it", () => {
        // gpt-realtime-2 is an alias of gpt-realtime-2.1 today, but it was a
        // separately metered model with its own Azure meters.
        expect(
            resolveLedgerLabel(
                "azure",
                "gpt-realtime-2 Audio opt Gl 1M Tokens",
            ),
        ).toEqual({ kind: "model", model: "gpt-realtime-2" });
    });

    it("preserves a release's former canonical id without a table entry", () => {
        // Identity is not an alias: the id names the same accounting identity
        // on every vendor, whether or not the usage ledger recorded it that month.
        expect(resolveLedgerLabel("ovhcloud", "mistral")).toEqual({
            kind: "model",
            model: "mistral",
        });
        expect(
            resolveLedgerLabel("ovhcloud", "mistralai/mistral-small-4"),
        ).toEqual({
            kind: "model",
            model: "mistralai/mistral-small-4",
        });
    });

    it("does not join a registry alias that is not a reviewed label", () => {
        expect(resolveLedgerLabel("azure", "gpt-5-mini")).toEqual({
            kind: "unmapped",
            label: "gpt-5-mini",
        });
    });

    it("prefers a label qualified by the ledger SKU or line item", () => {
        expect(
            resolveLedgerLabel("google", "veo-3-fast", {
                sku: "Veo 3 Fast 1080p Audio Video Generation",
                name: "Vertex AI — Veo 3 Fast 1080p Audio Video Generation",
            }),
        ).toEqual({ kind: "model", model: "veo-1080p" });
        expect(
            resolveLedgerLabel("replicate", "wan-video/wan-2.7-i2v", {
                sku: "video_output_duration_seconds",
                name: "wan-video/wan-2.7-i2v — Output video duration (seconds): wan-27-i2v-720p",
            }),
        ).toEqual({ kind: "model", model: "wan-pro" });
        expect(
            resolveLedgerLabel("google", "veo-3-fast", {
                sku: "3 provider SKUs",
                name: "veo-3-fast",
            }),
        ).toEqual({ kind: "shared", models: ["veo", "veo-1080p"] });
    });

    it("maps September's reviewed Wan 1080p invoice line to the billed model only", () => {
        const qualifiers = {
            month: "2026-09",
            sku: "Output video duration (seconds): wan-27-i2v-1080p",
        };
        expect(
            resolveLedgerLabel("replicate", "wan-pro-1080p", qualifiers),
        ).toEqual({
            kind: "model",
            model: "alibaba/wan-2.7",
        });
        expect(
            resolveLedgerLabel("replicate", "wan-pro-1080p", {
                ...qualifiers,
                month: "2026-08",
            }).kind,
        ).toBe("unmapped");
        expect(
            resolveLedgerLabel("replicate", "wan-pro-1080p", {
                ...qualifiers,
                month: "2026-10",
            }).kind,
        ).toBe("unmapped");
    });

    it("applies the dated rule for the row's month when a label changed meaning", () => {
        // Fireworks billed MiniMax M2.7 to the metered model ID `minimax` until May
        // 2026; from June `minimax` ran on M3 and `minimax-m2.7` took over.
        expect(
            resolveLedgerLabel("fireworks", "MiniMax M2.7", {
                month: "2026-05",
            }),
        ).toEqual({ kind: "model", model: "minimax" });
        expect(
            resolveLedgerLabel("fireworks", "MiniMax M2.7", {
                month: "2026-07",
            }),
        ).toEqual({ kind: "model", model: "minimax-m2.7" });
    });

    it("leaves a dated label unmapped in months no rule covers", () => {
        expect(
            resolveLedgerLabel("aws", "claude-opus-4-5", { month: "2026-06" }),
        ).toEqual({ kind: "unmapped", label: "claude-opus-4-5" });
        expect(
            resolveLedgerLabel("aws", "claude-opus-4-5", { month: "2026-04" }),
        ).toEqual({ kind: "model", model: "claude-legacy" });
    });

    it("reports a label that serves several metered models as shared", () => {
        expect(resolveLedgerLabel("elevenlabs", "eleven_v3")).toEqual({
            kind: "shared",
            models: ["elevenlabs", "eleven-dialogue"],
        });
    });

    it("reports a reviewed label with no metered model as provider-only", () => {
        expect(
            resolveLedgerLabel("replicate", "topazlabs/image-upscale"),
        ).toEqual({ kind: "provider-only", label: "topazlabs/image-upscale" });
    });

    it("reports an unknown label as unmapped", () => {
        expect(resolveLedgerLabel("azure", "Mystery Meter")).toEqual({
            kind: "unmapped",
            label: "Mystery Meter",
        });
    });
});

describe("resolveLedgerLabel with a blank model label", () => {
    it("resolves a blank label through its SKU when the table lists the SKU", () => {
        expect(
            resolveLedgerLabel("google", "", {
                sku: "LLM Grounding with Google Search tool - Predictions",
                name: "grounding-google-search",
                month: "2026-06",
            }),
        ).toEqual({ kind: "model", model: "gemini-search" });
    });

    it("stays blank when neither the SKU nor the line item is a reviewed label", () => {
        expect(
            resolveLedgerLabel("aws", "", {
                sku: "Amazon Bedrock",
                name: "Amazon Bedrock",
                month: "2026-06",
            }),
        ).toEqual({ kind: "blank" });
    });
});

describe("September billed SKU reconciliation", () => {
    it("separates text and image output under the same Google billing family", () => {
        const resolve = (sku: string, month = "2026-09") =>
            resolveLedgerLabel("google", "", { sku, name: "Vertex AI", month });
        expect(
            resolve("Gemini 3.0 / 3.1 Pro Image Output - Predictions"),
        ).toEqual({ kind: "model", model: "nanobanana-pro" });
        expect(
            resolve("Gemini 3.0 / 3.1 Pro Text Output - Predictions"),
        ).toEqual({ kind: "model", model: "gemini-large" });
        expect(
            resolve(
                "Gemini 3.0 / 3.1 Pro Image Output - Predictions",
                "2026-08",
            ).kind,
        ).toBe("unmapped");
        // The shared image input SKU does not prove which of the two was used.
        expect(
            resolve("Gemini 3.0 / 3.1 Pro Image Input - Predictions").kind,
        ).toBe("blank");
    });

    it("uses the billed Veo SKU without changing earlier canonical identities", () => {
        expect(
            resolveLedgerLabel("replicate", "", {
                sku: "Output video duration (seconds): veo-3.1-fast-with-audio",
                name: "google/veo-3.1-fast",
                month: "2026-09",
            }),
        ).toEqual({ kind: "shared", models: ["veo", "veo-1080p"] });
        expect(
            resolveLedgerLabel("replicate", "google/veo-3.1-fast", {
                month: "2026-01",
            }),
        ).toEqual({ kind: "model", model: "google/veo-3.1-fast" });
    });
});

describe("retired accounting identities", () => {
    it("retains explicitly registered historical model IDs after runtime retirement", () => {
        expect(
            resolveLedgerLabel("bytedance", "seedance", { month: "2026-02" }),
        ).toEqual({ kind: "model", model: "seedance" });
        expect(
            resolveLedgerLabel("airforce", "grok-video", { month: "2026-03" }),
        ).toEqual({ kind: "model", model: "grok-video" });
        expect(
            resolveLedgerLabel("modal", "ltx-2", { month: "2026-02" }),
        ).toEqual({ kind: "model", model: "ltx-2" });
        // Former canonical IDs that now resolve as aliases of a newer model.
        expect(
            resolveLedgerLabel("azure", "deepseek/deepseek-v4.1-flash"),
        ).toEqual({ kind: "model", model: "deepseek/deepseek-v4.1-flash" });
        // A retired model's alias is still not an accounting identity.
        expect(
            resolveLedgerLabel("airforce", "imagen", { month: "2026-03" }).kind,
        ).toBe("unmapped");
        // A reviewed provider-only label remains provider-only.
        expect(
            resolveLedgerLabel("replicate", "bytedance/seedance-1-lite").kind,
        ).toBe("provider-only");
    });
});
