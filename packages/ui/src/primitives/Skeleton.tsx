import { cn } from "../lib/cn.ts";

const shapeClasses = {
    // Stands in for a card or tile.
    card: "polli:rounded-card",
    // A line of text or a number.
    text: "polli:rounded-md",
    // Fills a frame that clips its own corners, like an image strip in a card.
    media: "",
} as const;

export type SkeletonProps = {
    shape?: keyof typeof shapeClasses;
    /** Size only (height, width, aspect ratio); the shape sets the corners. */
    className?: string;
};

/** Every block follows the same clock, so all pulse together whenever they appear. */
function joinPulse(block: HTMLSpanElement | null) {
    for (const pulse of block?.getAnimations() ?? []) pulse.startTime = 0;
}

/**
 * A pulsing block that holds the place of content still loading, at the size
 * of what replaces it. All blocks on a page pulse together. Decorative: mark
 * the loading region with aria-busy. Still under reduced motion.
 */
export function Skeleton({ shape = "card", className }: SkeletonProps) {
    return (
        <span
            ref={joinPulse}
            aria-hidden="true"
            className={cn("polli-skeleton", shapeClasses[shape], className)}
        />
    );
}
