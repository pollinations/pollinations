import { InlineLink } from "@pollinations/ui";
import { WalletKindIcon } from "@pollinations/ui/wallet";
import { useId, useRef } from "react";
import { freeModelAccess } from "../../../../shared/registry/free-model-limits";

export function RunStatBadge({
    agentName,
    cost,
    time,
    paidOnly,
    pricingHref,
}: {
    agentName?: string;
    cost?: string;
    time?: string;
    paidOnly: boolean;
    pricingHref: string;
}) {
    const id = useId();
    const panel = useRef<HTMLDivElement>(null);
    const anchor = `--stat-${id}`;
    const missingPrice =
        agentName && !cost ? "Price history unavailable" : undefined;
    const walletKind = paidOnly ? "paid" : "tier";
    const costDetail = !cost
        ? (missingPrice ?? "No estimate available yet.")
        : cost === "Free"
          ? freeModelAccess(paidOnly)
          : agentName
            ? "Median cost of successful paid runs over the last 7 days. The price depends on which models and tools the agent uses and how many times it calls them."
            : "Median cost of a successful paid request over the last 7 days. Your settings can change the price.";
    const hidePanel = () => panel.current?.hidePopover();

    return (
        // Inline: it opens the sentence that the description continues.
        <div
            className="inline"
            onPointerEnter={(event) => {
                if (event.pointerType === "mouse") panel.current?.showPopover();
            }}
            onPointerLeave={(event) => {
                if (
                    event.pointerType === "mouse" &&
                    !panel.current?.contains(document.activeElement)
                ) {
                    hidePanel();
                }
            }}
        >
            <button
                type="button"
                popoverTarget={id}
                popoverTargetAction="show"
                style={{ anchorName: anchor }}
                aria-label={`${agentName ? `Typical ${agentName} run, ` : ""}${missingPrice ?? `Median cost ${cost ?? "unavailable"}`}, average time ${time ?? "unavailable"}`}
                className="inline-flex cursor-help items-baseline gap-1 rounded-sm tabular-nums"
            >
                {agentName && (
                    <span className="text-theme-text-muted">
                        Typical {agentName} run ·
                    </span>
                )}
                {missingPrice ? (
                    <span className="text-theme-text-muted">
                        {missingPrice}
                        {time && ` · ${time}`}
                    </span>
                ) : cost || time ? (
                    <>
                        <span
                            className={
                                walletKind === "paid"
                                    ? "polli-wallet-text-paid"
                                    : "polli-wallet-text-tier"
                            }
                        >
                            {cost ?? "—"}
                        </span>
                        <WalletKindIcon
                            kind={walletKind}
                            className="self-center"
                        />
                        <span
                            aria-hidden="true"
                            className="text-theme-text-muted"
                        >
                            ·
                        </span>
                        {time ?? "—"}
                        {!agentName && (
                            <span className="text-theme-text-muted">
                                on average
                            </span>
                        )}
                    </>
                ) : (
                    <>
                        <span className="text-theme-text-muted">
                            Measuring…
                        </span>
                        <WalletKindIcon
                            kind={walletKind}
                            className="self-center"
                        />
                    </>
                )}
            </button>
            <div
                ref={panel}
                id={id}
                popover="auto"
                style={{ positionAnchor: anchor }}
                className="play-stat-popover w-64 max-w-[calc(100vw-1.5rem)] space-y-2 rounded-lg bg-surface-menu px-3 py-2 text-xs text-theme-text-base shadow-lg"
            >
                <p>
                    <strong>Cost.</strong> {costDetail}{" "}
                    <InlineLink
                        href={pricingHref}
                        tone="quiet"
                        style={{ fontWeight: "inherit" }}
                    >
                        Pricing
                    </InlineLink>
                </p>
                <p>
                    <strong>Time.</strong>{" "}
                    {time
                        ? "Average time to complete a successful request over the last 7 days."
                        : "No estimate available yet."}{" "}
                    <InlineLink
                        href="https://model-monitor.pollinations.ai"
                        onBlur={hidePanel}
                        tone="quiet"
                        style={{ fontWeight: "inherit" }}
                    >
                        Model Monitor
                    </InlineLink>
                </p>
            </div>
        </div>
    );
}
