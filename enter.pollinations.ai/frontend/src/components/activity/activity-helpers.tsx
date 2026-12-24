import {
    Button,
    CardIcon,
    DownloadIcon,
    formatCount,
    SproutIcon,
    Tooltip,
} from "@pollinations/ui";
import { PaidChip, TierChip } from "@pollinations/ui/wallet";
import type { FC, KeyboardEvent, ReactNode } from "react";
import { saveBlob } from "./activity-csv";
import {
    formatActivityPollenThreshold,
    spokenDollars,
    withDollar,
} from "./format-activity-pollen";
import type { Metric } from "./types";

export function clearActivitySelectionOnEscape(
    event: KeyboardEvent<HTMLElement>,
    clear: () => void,
): void {
    // Portalled calendars/filters own Escape; React still bubbles their events here.
    if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        !(event.target instanceof Element) ||
        !event.currentTarget.contains(event.target)
    )
        return;
    event.preventDefault();
    clear();
    if (event.target instanceof SVGElement) event.target.blur();
}

type CsvDownloadButtonProps = {
    disabled: boolean;
    disabledReason: string;
    onClick: () => void;
};

export const CsvDownloadButton: FC<CsvDownloadButtonProps> = ({
    disabled,
    disabledReason,
    onClick,
}) => {
    const button = (
        <Button
            as="button"
            onClick={onClick}
            disabled={disabled}
            size="sm"
            className="gap-2 whitespace-nowrap"
        >
            <DownloadIcon className="h-4 w-4 shrink-0" />
            CSV
        </Button>
    );

    return disabled ? (
        <Tooltip
            triggerAs="span"
            content={disabledReason}
            align="center"
            className="inline-flex polli:cursor-not-allowed"
        >
            {button}
        </Tooltip>
    ) : (
        button
    );
};

/** Same height as the chart so the card never jumps. */
export const ActivityEmptyState: FC<{ children: ReactNode }> = ({
    children,
}) => (
    <div className="flex h-[180px] items-center justify-center text-center">
        <p className="max-w-md text-sm text-theme-text-muted">{children}</p>
    </div>
);

/**
 * Saves a fetched attachment under the server's file name. The account API
 * takes a bearer token, which a plain link navigation can't send.
 */
export async function downloadFile(
    response: Pick<Response, "ok" | "status" | "headers" | "blob">,
): Promise<void> {
    if (!response.ok) throw new Error(`Download failed (${response.status})`);
    const filename =
        response.headers
            .get("Content-Disposition")
            ?.match(/filename="([^"]+)"/)?.[1] ?? "download.csv";
    saveBlob(await response.blob(), filename);
}

export function formatActivityChartDate(
    date: Date,
    isHourly: boolean,
): { label: string; fullDate: string } {
    return {
        label: isHourly
            ? date.toLocaleTimeString("en-US", {
                  timeZone: "UTC",
                  hour: "2-digit",
                  minute: "2-digit",
                  hour12: false,
              })
            : date.toLocaleDateString("en-US", {
                  timeZone: "UTC",
                  month: "short",
                  day: "numeric",
              }),
        fullDate: date.toLocaleDateString("en-US", {
            timeZone: "UTC",
            weekday: "short",
            year: "numeric",
            month: "short",
            day: "numeric",
            ...(isHourly && {
                hour: "2-digit",
                minute: "2-digit",
                hour12: false,
            }),
        }),
    };
}

export function PollenUsageBadges(usage: {
    metric: Metric;
    paidPollen: number;
    tierPollen: number;
    paidRequests: number;
    tierRequests: number;
}) {
    const isPollen = usage.metric === "pollen";
    const paid = isPollen
        ? formatActivityPollenThreshold(usage.paidPollen)
        : formatCount(usage.paidRequests);
    const quest = isPollen
        ? formatActivityPollenThreshold(usage.tierPollen)
        : formatCount(usage.tierRequests);
    return (
        // Same-width chips with left-aligned digits, so rows line up; the pair
        // sits at the right edge. 6rem fits threshold amounts such as "<$0.0001".
        <div className="ml-auto grid w-max grid-cols-1 items-center gap-1 @[32rem]:grid-cols-2">
            <PaidChip
                size="sm"
                className="w-24 cursor-help justify-start gap-2 whitespace-nowrap tabular-nums"
                title={isPollen ? "Paid balance" : "Paid requests"}
                aria-label={
                    isPollen
                        ? `Paid balance, ${spokenDollars(paid)}`
                        : `${paid} paid requests`
                }
            >
                <CardIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {isPollen ? withDollar(paid) : paid}
            </PaidChip>
            <TierChip
                size="sm"
                className="w-24 cursor-help justify-start gap-2 whitespace-nowrap tabular-nums"
                title={isPollen ? "Quest balance" : "Quest requests"}
                aria-label={
                    isPollen
                        ? `Quest balance, ${spokenDollars(quest)}`
                        : `${quest} Quest requests`
                }
            >
                <SproutIcon
                    className="h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                />
                {isPollen ? withDollar(quest) : quest}
            </TierChip>
        </div>
    );
}
