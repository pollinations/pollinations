import { BotIcon, FileIcon, TokensIcon, WarningIcon } from "@pollinations/ui";
import { SAFETY_FEATURES } from "@shared/schemas/safety.ts";
import type { FC, ReactNode } from "react";
import { formatSafetyMax } from "../../lib/safety-options.ts";

const Legend: FC<{
    Icon: FC<{ className?: string }>;
    children: ReactNode;
}> = ({ Icon, children }) => (
    <p className="flex items-start gap-1.5">
        <Icon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>{children}</span>
    </p>
);

/** Shared by every tab whose cards show "Requests /$1". */
export const RequestsLegend: FC = () => (
    <Legend Icon={TokensIcon}>
        <strong>Requests /$1:</strong> how many typical requests $1 buys, based
        on the last 7 days. A dash means not enough data yet.
    </Legend>
);

export const SafetyLegend: FC = () => (
    <div className="space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted">
        <Legend Icon={FileIcon}>
            <strong>/M chars:</strong> per million characters, billed per
            started 1,000. Checking a prompt costs at most{" "}
            {formatSafetyMax(SAFETY_FEATURES)} per request.
        </Legend>
        <Legend Icon={BotIcon}>
            <strong>Required checks:</strong> some models and agents always run
            checks. The caller pays, even if the prompt is blocked.
        </Legend>
        <Legend Icon={WarningIcon}>
            <strong>Limits:</strong> only input text is checked, and checks can
            make mistakes.
        </Legend>
        <RequestsLegend />
    </div>
);
