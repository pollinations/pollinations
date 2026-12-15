import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { VideoPlayer } from "./VideoPlayer.tsx";

it("preloads local video frames without starting playback", () => {
    const html = renderToStaticMarkup(<VideoPlayer src="blob:clip" />);
    expect(html).toContain('src="blob:clip"');
    expect(html).toContain('preload="auto"');
    expect(html).not.toMatch(/<video[^>]*\b(controls|autoplay)\b/i);
    expect(html).toContain('aria-label="Play"');
    expect(html).toMatch(/<input[^>]*type="range"[^>]*aria-label="Seek"/);
});

it("limits remote clips to metadata before playback", () => {
    const html = renderToStaticMarkup(
        <VideoPlayer src="https://example.com/clip.mp4" />,
    );
    expect(html).toContain('preload="metadata"');
});
