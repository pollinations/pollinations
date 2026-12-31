import { useAmountDisplay } from "./ReconcilePro";

const GAUGE_PALETTE = {
    wallet: {
        leftFill: "bg-paid-soft",
        rightFill: "bg-tier-soft",
    },
    neutral: {
        leftFill: "bg-theme-text-strong/70",
        rightFill: "bg-theme-text-muted/40",
    },
};

export type GaugePalette = keyof typeof GAUGE_PALETTE;

export function gaugeParts(left: number, right: number) {
    const total = left + right;
    if (total <= 0) return null;
    return {
        leftPct: (left / total) * 100,
        rightPct: (right / total) * 100,
    };
}

export function Gauge({
    className = "w-24",
    left,
    leftLabel,
    palette = "wallet",
    right,
    rightLabel,
}: {
    className?: string;
    left: number;
    leftLabel: string;
    palette?: GaugePalette;
    right: number;
    rightLabel: string;
}) {
    const { fmtUnsignedPct } = useAmountDisplay();
    const parts = gaugeParts(left, right);
    if (!parts) return <span className="text-theme-text-soft">–</span>;
    const colors = GAUGE_PALETTE[palette];
    const label = `${leftLabel} ${fmtUnsignedPct(parts.leftPct)} · ${rightLabel} ${fmtUnsignedPct(parts.rightPct)}`;
    return (
        <div
            className={`flex h-2 overflow-hidden rounded-sm ${className}`}
            role="img"
            aria-label={label}
            title={label}
        >
            <div
                className={`h-full ${colors.leftFill}`}
                style={{ width: `${parts.leftPct}%` }}
            />
            <div
                className={`h-full ${colors.rightFill}`}
                style={{ width: `${parts.rightPct}%` }}
            />
        </div>
    );
}
