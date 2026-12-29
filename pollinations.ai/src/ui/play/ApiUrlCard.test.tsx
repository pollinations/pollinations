import { renderToStaticMarkup } from "react-dom/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { assert, describe, expect, it, vi } from "vitest";
import { ApiUrlCard, apiExample } from "./ApiUrlCard";

describe("API URL card", () => {
    it.each(["image", "video", "audio"])(
        "copies a GET URL for %s",
        (category) => {
            const url = `https://gen.pollinations.ai/${category}/hello%20%26%20world?model=vendor%2Fmodel&voice=nova&key=YOUR_API_KEY`;
            const html = renderToStaticMarkup(<ApiUrlCard url={url} />);
            expect(apiExample(url)).toBe(url);
            expect(html).toContain("API quickstart");
            expect(html).toContain('aria-label="Copy code"');
            expect(html).toContain(">URL</span>");
            expect(html).toContain(renderToStaticMarkup(<code>{url}</code>));
        },
    );

    it.each([
        {
            url: "https://gen.pollinations.ai/image/test?seed=42&key=YOUR_API_KEY",
            fields: undefined,
        },
        {
            url: "https://gen.pollinations.ai/v1/responses",
            fields: { input: "I'm ready" },
        },
    ])(
        "keeps $url selectable and copies the complete example",
        async ({ url, fields }) => {
            const writeText = vi.fn(async () => {});
            vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
            vi.stubGlobal("navigator", { clipboard: { writeText } });
            let renderer: ReactTestRenderer | undefined;
            try {
                await act(async () => {
                    renderer = create(<ApiUrlCard url={url} fields={fields} />);
                });
                assert.isDefined(renderer);
                const root = renderer.root;
                const button = root.findByType("button");
                expect(button.findAllByType("code")).toHaveLength(0);
                const example = apiExample(url, fields);
                expect(root.findByType("code").children).toEqual([example]);
                await act(async () => {
                    button.props.onClick({ stopPropagation: vi.fn() });
                });
                expect(writeText).toHaveBeenCalledWith(example);
            } finally {
                await act(async () => renderer?.unmount());
                vi.unstubAllGlobals();
            }
        },
    );

    it("copies a JSON request for an agent", () => {
        const example = apiExample("https://gen.pollinations.ai/v1/responses", {
            model: "community/pollinations-ai/floret",
            input: "Hello",
            stream: true,
        });
        expect(example).toContain("Content-Type: application/json");
        expect(example).toContain('"input":"Hello"');
        expect(example).not.toContain("-o output.mp3");
    });

    it("uses a bearer header for isolated staging GETs", () => {
        vi.stubEnv("VITE_ISOLATED_STAGING", "1");
        try {
            const url = "https://gen.pollinations.dev/image/test?model=flux";
            const example = apiExample(`${url}&key=YOUR_API_KEY`);
            expect(example).toContain(`curl '${url}'`);
            expect(example).toContain("Authorization: Bearer YOUR_API_KEY");
            const html = renderToStaticMarkup(<ApiUrlCard url={url} />);
            expect(html).toContain(">cURL</span>");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("copies a multipart transcription request", () => {
        const example = apiExample(
            "https://gen.pollinations.ai/v1/audio/transcriptions",
            {
                model: "openai/whisper-1",
                file: "YOUR_AUDIO_FILE",
                language: "en",
            },
        );
        expect(example).toContain("-F 'file=@YOUR_AUDIO_FILE'");
        expect(example).toContain("-F 'language=en'");
        expect(example).toContain("Authorization: Bearer YOUR_API_KEY");
        expect(example).not.toContain("?key=");
    });

    it("downloads separated tracks into a ZIP", () => {
        const example = apiExample(
            "https://gen.pollinations.ai/alpha/audio/stem-separation",
            { file: "clip.wav" },
        );
        expect(example).toContain("-F 'file=@clip.wav'");
        expect(example).toContain("-o stems.zip");
    });

    it("copies a JSON speech request", () => {
        const example = apiExample(
            "https://gen.pollinations.ai/v1/audio/speech",
            {
                model: "elevenlabs/eleven-v3",
                input: "I'm ready",
            },
        );
        expect(example).toContain("Content-Type: application/json");
        expect(example).toContain("input");
        expect(example).toContain("I'\\''m ready");
        expect(example).toContain("-o output.mp3");
    });

    it.each([
        "google/gemini-3.8-flash-tts",
        "google/gemini-3.8-flash-lite-tts",
        "qwen/qwen3-tts-flash",
        "qwen/qwen-audio-3.0-tts-flash",
    ])("saves %s speech to a WAV file", (model) => {
        const example = apiExample(
            "https://gen.pollinations.ai/v1/audio/speech",
            {
                model,
                input: "I'm ready",
                voice: "alloy",
            },
        );
        expect(example).toContain("-o output.wav");
        expect(example).not.toContain("output.mp3");
    });

    it("uses the canonical file field for voice transforms", () => {
        const example = apiExample(
            "https://gen.pollinations.ai/v1/audio/voice-changer",
            {
                model: "elevenlabs/eleven-multilingual-sts-v2",
                file: "YOUR_AUDIO_FILE",
            },
        );
        expect(example).toContain("-F 'file=@YOUR_AUDIO_FILE'");
    });
    it("copies a Decide JSON request without an audio output", () => {
        const endpoint = "https://gen.pollinations.ai/alpha/decisions";
        const example = apiExample(endpoint, {
            state: "My export failed",
            questions: { decision: { type: "noul", instructions: "Urgent?" } },
        });
        expect(example).toContain("Content-Type: application/json");
        expect(example).toContain('"type":"noul"');
        expect(example).not.toContain("output.mp3");
        const pending = renderToStaticMarkup(
            <ApiUrlCard url={endpoint} pendingMessage="Complete the form." />,
        );
        expect(pending).toContain("Complete the form.");
        expect(pending).not.toContain("<button");
    });
});
