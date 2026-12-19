import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
    type UseMediaPlaybackOptions,
    type UseMediaPlaybackResult,
    useMediaPlayback,
} from "./use-media-playback.ts";

let renderer: ReactTestRenderer | undefined;

function fakeMedia() {
    const media = {
        paused: true,
        ended: false,
        currentTime: 0,
        duration: 42,
        readyState: 4,
        volume: 1,
        muted: false,
        play: vi.fn(async () => {
            media.paused = false;
        }),
        pause: vi.fn(() => {
            media.paused = true;
        }),
        closest: vi.fn(() => null as unknown),
        ownerDocument: {
            querySelectorAll: vi.fn(() => [] as unknown[]),
        },
        parentElement: { requestFullscreen: vi.fn(async () => {}) },
    };
    return media;
}

type FakeMedia = ReturnType<typeof fakeMedia>;

async function render(options: UseMediaPlaybackOptions = {}) {
    let result!: UseMediaPlaybackResult<HTMLMediaElement>;
    function Probe(props: UseMediaPlaybackOptions) {
        result = useMediaPlayback(props);
        return null;
    }
    await act(async () => {
        renderer = create(<Probe {...options} />);
    });
    const media = fakeMedia();
    result.mediaRef(media as unknown as HTMLMediaElement);
    const event = { currentTarget: media } as never;
    return {
        playback: () => result,
        media,
        event,
        rerender: async (next: UseMediaPlaybackOptions) => {
            await act(async () => renderer?.update(<Probe {...next} />));
            result.mediaRef(media as unknown as HTMLMediaElement);
        },
    };
}

beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it("toggles play and pause, tracking position and duration", async () => {
    const { playback, media, event } = await render();

    await act(async () => playback().toggle());
    expect(media.play).toHaveBeenCalledOnce();
    await act(async () => playback().handlers.onPlay(event));
    expect(playback().playing).toBe(true);

    await act(async () => playback().handlers.onDurationChange(event));
    expect(playback().duration).toBe(42);
    media.currentTime = 7;
    await act(async () => playback().handlers.onTimeUpdate(event));
    expect(playback().position).toBe(7);

    await act(async () => playback().toggle());
    expect(media.pause).toHaveBeenCalledOnce();
    await act(async () => playback().handlers.onPause(event));
    expect(playback().playing).toBe(false);
    // Without resetOnPause the playhead stays where it paused.
    expect(media.currentTime).toBe(7);
});

it("seeks, ends, and rewinds on pause when resetOnPause is set", async () => {
    const { playback, media, event } = await render({ resetOnPause: true });

    await act(async () => playback().seek(12));
    expect(media.currentTime).toBe(12);
    expect(playback().position).toBe(12);

    await act(async () => playback().handlers.onPlay(event));
    await act(async () => playback().handlers.onPause(event));
    expect(media.currentTime).toBe(0);

    await act(async () => playback().handlers.onPlay(event));
    await act(async () => playback().handlers.onEnded());
    expect(playback().playing).toBe(false);
});

it("controls volume and mute on the element", async () => {
    const { playback, media, event } = await render();

    await act(async () => playback().setVolume(0.4));
    expect(media.volume).toBe(0.4);
    expect(playback().volume).toBe(0.4);

    await act(async () => playback().toggleMute());
    expect(media.muted).toBe(true);
    expect(playback().muted).toBe(true);

    media.volume = 0.9;
    media.muted = false;
    await act(async () => playback().handlers.onVolumeChange(event));
    expect(playback().volume).toBe(0.9);
    expect(playback().muted).toBe(false);
});

it("surfaces play failures except interruptions, and load errors", async () => {
    const onDuration = vi.fn();
    const { playback, media } = await render({ onDuration });
    media.play.mockRejectedValueOnce(
        new DOMException("interrupted", "AbortError"),
    );
    await act(async () => playback().toggle());
    expect(playback().error).toBe(false);

    media.paused = true;
    media.play.mockRejectedValueOnce(
        new DOMException("denied", "NotAllowedError"),
    );
    await act(async () => playback().toggle());
    expect(playback().error).toBe(true);

    await act(async () => playback().handlers.onLoadStart());
    expect(playback().error).toBe(false);
    expect(playback().position).toBe(0);
    expect(playback().duration).toBe(0);

    await act(async () => playback().handlers.onError());
    expect(playback().error).toBe(true);
    expect(onDuration).toHaveBeenCalledWith(null);
});

it("reports unknown duration when metadata never arrives", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("window", {
        setTimeout: globalThis.setTimeout,
        clearTimeout: globalThis.clearTimeout,
    });
    const onDuration = vi.fn();
    const { playback, media, event } = await render({
        src: "blob:clip",
        onDuration,
    });
    media.readyState = 0;
    await act(async () => {
        vi.advanceTimersByTime(5000);
    });
    expect(onDuration).toHaveBeenCalledWith(null);

    media.duration = Number.POSITIVE_INFINITY;
    await act(async () => playback().handlers.onLoadedMetadata(event));
    expect(playback().duration).toBe(0);
    expect(onDuration).toHaveBeenLastCalledWith(null);
});

it("pauses when disabled and pauses sibling clips in the same tile", async () => {
    const { playback, media, event, rerender } = await render({
        exclusiveWithin: ".polli-upload-tile",
    });
    const other: FakeMedia = fakeMedia();
    other.paused = false;
    media.closest.mockReturnValue({});
    media.ownerDocument.querySelectorAll.mockReturnValue([media, other]);

    await act(async () => playback().handlers.onPlay(event));
    expect(other.pause).toHaveBeenCalledOnce();
    expect(media.pause).not.toHaveBeenCalled();

    await rerender({ exclusiveWithin: ".polli-upload-tile", disabled: true });
    expect(media.pause).toHaveBeenCalledOnce();
});

it("toggles fullscreen on the element's parent", async () => {
    const exitFullscreen = vi.fn(async () => {});
    vi.stubGlobal("document", {
        fullscreenElement: null,
        fullscreenEnabled: true,
        exitFullscreen,
    });
    const { playback, media } = await render();

    await act(async () => playback().toggleFullscreen());
    expect(media.parentElement.requestFullscreen).toHaveBeenCalledOnce();
    expect(exitFullscreen).not.toHaveBeenCalled();
});
