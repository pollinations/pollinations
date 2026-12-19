import type { SyntheticEvent } from "react";
import { act, create } from "react-test-renderer";
import { expect, test, vi } from "vitest";
import { useMediaPlayback } from "./use-media-playback.ts";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

function render(options: Parameters<typeof useMediaPlayback>[0]) {
    const holder: { current: ReturnType<typeof useMediaPlayback> | null } = {
        current: null,
    };
    function Probe() {
        holder.current = useMediaPlayback(options);
        return null;
    }
    act(() => {
        create(<Probe />);
    });
    return () => {
        if (!holder.current) throw new Error("hook did not run");
        return holder.current;
    };
}

function eventOn(element: Record<string, unknown>) {
    return {
        currentTarget: element,
    } as unknown as SyntheticEvent<HTMLMediaElement>;
}

test("follows play, pause, time and duration events", () => {
    const onDuration = vi.fn();
    const playback = render({ src: "clip.mp3", onDuration });
    const element = { duration: 12.5, currentTime: 3, ended: false };

    act(() => playback().handlers.onPlay(eventOn(element)));
    expect(playback().playing).toBe(true);

    act(() => playback().handlers.onTimeUpdate(eventOn(element)));
    expect(playback().position).toBe(3);

    act(() => playback().handlers.onDurationChange(eventOn(element)));
    expect(playback().duration).toBe(12.5);
    expect(onDuration).toHaveBeenCalledWith(12.5);

    act(() => playback().handlers.onPause(eventOn(element)));
    expect(playback().playing).toBe(false);
});

test("rewinds on pause only when asked to", () => {
    const element = { duration: 5, currentTime: 2, ended: false };
    const resetting = render({ src: "clip.mp3", resetOnPause: true });
    act(() => resetting().handlers.onPause(eventOn(element)));
    expect(element.currentTime).toBe(0);

    const resuming = render({ src: "clip.mp3" });
    element.currentTime = 2;
    act(() => resuming().handlers.onPause(eventOn(element)));
    expect(element.currentTime).toBe(2);
});

test("flags an unreadable preview on a media error", () => {
    const onDuration = vi.fn();
    const playback = render({ src: "clip.mp3", onDuration });

    act(() => playback().handlers.onError());

    expect(playback().error).toBe(true);
    expect(onDuration).toHaveBeenCalledWith(null);
});

test("plays and pauses the element it is attached to", () => {
    const play = vi.fn().mockResolvedValue(undefined);
    const pause = vi.fn();
    const playback = render({ src: "clip.mp3" });
    const element = { paused: true, play, pause };
    act(() => {
        playback().mediaRef.current = element as unknown as HTMLMediaElement;
    });

    act(() => playback().toggle());
    expect(play).toHaveBeenCalled();

    element.paused = false;
    act(() => playback().toggle());
    expect(pause).toHaveBeenCalled();
});

test("seeks the element and the reported position together", () => {
    const playback = render({ src: "clip.mp3" });
    const element = { currentTime: 0 };
    act(() => {
        playback().mediaRef.current = element as unknown as HTMLMediaElement;
    });

    act(() => playback().seek(4.5));

    expect(element.currentTime).toBe(4.5);
    expect(playback().position).toBe(4.5);
});
