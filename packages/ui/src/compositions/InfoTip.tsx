import type { FC, ReactNode } from "react";
import { Tooltip } from "../primitives/Tooltip.tsx";

type InfoTipProps = {
    text?: ReactNode;
    content?: ReactNode;
    label?: string;
    /** Also opens on tap. On by default so help works on phones. */
    tapEnabled?: boolean;
};

/**
 * Small "i" badge that opens a tooltip on hover, click, or focus.
 *
 * Quiet neutral badge and shared, viewport-clamped tooltip popup.
 * The help cursor indicates that more information is available. A ::before
 * hit area gives the 16px badge a 24px pointer target without changing how
 * it looks or lays out.
 */
export const InfoTip: FC<InfoTipProps> = ({
    text,
    content,
    label = "More info",
    tapEnabled = true,
}) => (
    // displayContents drops the inline wrapper so the badge centres on its row
    // instead of sitting on the text baseline.
    <Tooltip
        content={content ?? text}
        ariaLabel={label}
        className="polli:ml-1 polli:before:absolute polli:before:-inset-1 polli:before:content-['']"
        displayContents
        tapEnabled={tapEnabled}
    >
        <span className="polli:inline-flex polli:h-4 polli:w-4 polli:items-center polli:justify-center polli:rounded-full polli:bg-surface-menu polli:font-bold polli:text-[10px] polli:leading-none polli:text-theme-text-muted polli:transition-colors polli:hover:text-theme-text-strong">
            i
        </span>
    </Tooltip>
);
