import {
    ArrowRightIcon,
    Button,
    PauseIcon,
    PlayIcon,
    ScrollArea,
} from "@pollinations/ui";
import { useEffect, useRef, useState } from "react";
import { appIdentity, type DirectoryApp } from "../../data/publicStats";
import { AppTile, SpotlightTile } from "./cards";

export function SpotlightCarousel({ apps }: { apps: DirectoryApp[] }) {
    const [activeIndex, setActiveIndex] = useState(0);
    const [direction, setDirection] = useState<1 | -1>(1);
    const [hovered, setHovered] = useState(false);
    const [focusWithin, setFocusWithin] = useState(false);
    const [rotationPaused, setRotationPaused] = useState(false);
    const paused = hovered || focusWithin || rotationPaused;

    useEffect(() => {
        if (
            paused ||
            apps.length < 2 ||
            window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
            return;
        }

        const interval = window.setInterval(() => {
            setDirection(1);
            setActiveIndex((index) => (index + 1) % apps.length);
        }, 5_500);

        return () => window.clearInterval(interval);
    }, [apps.length, paused]);

    const app = apps[activeIndex];
    if (!app) return null;

    const move = (step: 1 | -1) => {
        setDirection(step);
        setActiveIndex((index) => (index + step + apps.length) % apps.length);
    };

    return (
        <section
            aria-label="Featured apps"
            aria-roledescription="carousel"
            className="min-w-0 overflow-hidden"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocusCapture={() => setFocusWithin(true)}
            onBlurCapture={(event) => {
                if (
                    !event.currentTarget.contains(event.relatedTarget as Node)
                ) {
                    setFocusWithin(false);
                }
            }}
        >
            <SpotlightTile
                app={app}
                direction={direction === -1 ? "back" : "forward"}
                action={
                    apps.length > 1 ? (
                        <div className="flex items-center gap-2">
                            <Button
                                size="icon"
                                intent="neutral"
                                className="motion-reduce:hidden"
                                aria-label={
                                    rotationPaused
                                        ? "Resume featured apps"
                                        : "Pause featured apps"
                                }
                                onClick={() =>
                                    setRotationPaused((value) => !value)
                                }
                            >
                                {rotationPaused ? (
                                    <PlayIcon className="size-4" />
                                ) : (
                                    <PauseIcon className="size-4" />
                                )}
                            </Button>
                            <Button
                                size="icon"
                                intent="neutral"
                                aria-label="Previous featured app"
                                onClick={() => move(-1)}
                            >
                                <ArrowRightIcon className="size-4 rotate-180" />
                            </Button>
                            <Button
                                size="icon"
                                intent="neutral"
                                aria-label="Next featured app"
                                onClick={() => move(1)}
                            >
                                <ArrowRightIcon className="size-4" />
                            </Button>
                        </div>
                    ) : undefined
                }
            />
        </section>
    );
}

export function AppCarousel({ apps }: { apps: DirectoryApp[] }) {
    const scroller = useRef<HTMLDivElement>(null);
    const drag = useRef<{
        pointerId: number;
        startX: number;
        startScroll: number;
    } | null>(null);
    const suppressClick = useRef(false);
    const [hovered, setHovered] = useState(false);
    const [focusWithin, setFocusWithin] = useState(false);
    const [interacting, setInteracting] = useState(false);
    const paused = hovered || focusWithin || interacting;

    useEffect(() => {
        if (
            paused ||
            apps.length < 2 ||
            window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ) {
            return;
        }
        const container = scroller.current;
        if (!container) return;

        let frame = 0;
        let previous: number | null = null;
        const tick = (time: number) => {
            const first = container.querySelector<HTMLElement>(
                '[data-loop-copy="0"][data-loop-index="0"]',
            );
            const repeated = container.querySelector<HTMLElement>(
                '[data-loop-copy="1"][data-loop-index="0"]',
            );
            const cycle =
                first && repeated ? repeated.offsetLeft - first.offsetLeft : 0;
            if (previous !== null && cycle > 0) {
                const elapsed = Math.min(time - previous, 32);
                container.scrollLeft += (cycle / 40_000) * elapsed;
                if (container.scrollLeft >= cycle) {
                    container.scrollLeft -= cycle;
                }
            }
            previous = time;
            frame = window.requestAnimationFrame(tick);
        };
        frame = window.requestAnimationFrame(tick);
        return () => window.cancelAnimationFrame(frame);
    }, [apps.length, paused]);

    return (
        <section
            aria-roledescription="carousel"
            aria-label="Apps built on Pollinations"
            className="flex min-w-0 flex-col gap-3"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            onFocusCapture={() => setFocusWithin(true)}
            onBlurCapture={(event) => {
                if (
                    !event.currentTarget.contains(event.relatedTarget as Node)
                ) {
                    setFocusWithin(false);
                }
            }}
        >
            <ScrollArea
                ref={scroller}
                axis="x"
                tabIndex={0}
                aria-label="Featured apps"
                className="apps-featured-rail cursor-grab select-none pb-4 active:cursor-grabbing"
                onClickCapture={(event) => {
                    if (suppressClick.current) {
                        event.preventDefault();
                        event.stopPropagation();
                        suppressClick.current = false;
                    }
                }}
                onPointerDown={(event) => {
                    setInteracting(true);
                    suppressClick.current = false;
                    if (event.pointerType === "mouse" && event.button === 0) {
                        drag.current = {
                            pointerId: event.pointerId,
                            startX: event.clientX,
                            startScroll: event.currentTarget.scrollLeft,
                        };
                    }
                }}
                onPointerMove={(event) => {
                    if (drag.current?.pointerId !== event.pointerId) return;
                    const distance = event.clientX - drag.current.startX;
                    if (!suppressClick.current && Math.abs(distance) > 5) {
                        // Capture only once it is a real drag; capturing on
                        // pointerdown retargets the click away from the link.
                        suppressClick.current = true;
                        event.currentTarget.setPointerCapture(event.pointerId);
                    }
                    event.currentTarget.scrollLeft =
                        drag.current.startScroll - distance;
                }}
                onPointerUp={(event) => {
                    if (drag.current?.pointerId === event.pointerId) {
                        drag.current = null;
                        if (
                            event.currentTarget.hasPointerCapture(
                                event.pointerId,
                            )
                        ) {
                            event.currentTarget.releasePointerCapture(
                                event.pointerId,
                            );
                        }
                    }
                    setInteracting(false);
                }}
                onPointerCancel={() => {
                    drag.current = null;
                    setInteracting(false);
                }}
                onPointerLeave={(event) => {
                    // An uncaptured press that leaves the rail releases
                    // outside it, so pointerup never reaches this element.
                    if (event.currentTarget.hasPointerCapture(event.pointerId))
                        return;
                    drag.current = null;
                    setInteracting(false);
                }}
            >
                <div className="flex items-stretch gap-4">
                    {[0, 1].map((copy) =>
                        apps.map((app, index) => (
                            <article
                                key={`${copy}-${appIdentity(app)}`}
                                data-loop-copy={copy}
                                data-loop-index={index}
                                aria-hidden={copy === 1 ? true : undefined}
                                aria-roledescription={
                                    copy === 0 ? "slide" : undefined
                                }
                                aria-label={
                                    copy === 0
                                        ? `${index + 1} of ${apps.length}`
                                        : undefined
                                }
                                className="w-59 shrink-0"
                            >
                                <AppTile
                                    app={app}
                                    tabIndex={copy === 1 ? -1 : undefined}
                                />
                            </article>
                        )),
                    )}
                </div>
            </ScrollArea>
        </section>
    );
}
