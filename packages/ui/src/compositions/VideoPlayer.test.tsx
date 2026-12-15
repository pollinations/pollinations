import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { VideoPlayer } from "./VideoPlayer.tsx";

it("leaves generated clips paused until the user plays them", () => {
    const html = renderToStaticMarkup(<VideoPlayer src="blob:clip" />);
    expect(html).toContain('src="blob:clip"');
    expect(html).not.toMatch(/<video[^>]*\b(controls|autoplay)\b/i);
    expect(html).toContain('aria-label="Play"');
    expect(html).toMatch(/<input[^>]*type="range"[^>]*aria-label="Seek"/);
});
