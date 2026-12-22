import {
    BotIcon,
    FileIcon,
    ShieldCheckIcon,
    WarningIcon,
} from "@pollinations/ui";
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

export const SafetyLegend: FC = () => (
    <div className="space-y-2 px-1 text-[13px] leading-snug text-theme-text-muted">
        <Legend Icon={ShieldCheckIcon}>
            <strong>safe:</strong> add it to a request, e.g.{" "}
            <code>safe=privacy,sexual</code>, and Bedrock Guardrails checks the
            prompt before the model runs. You pay for the checks you pick.
        </Legend>
        <Legend Icon={FileIcon}>
            <strong>/M chars:</strong> per million characters, billed per
            started 1,000. With <code>safe</code>, all checks together cost at
            most {formatSafetyMax(SAFETY_FEATURES)} per request. The caller
            pays, on top of the model price, even when a check blocks the
            prompt.
        </Legend>
        <Legend Icon={BotIcon}>
            <strong>Required checks:</strong> a model or agent with a{" "}
            <strong>checks</strong> chip runs its publisher’s checks on every
            text prompt, at these prices. Embedding inputs and transcription
            prompts aren’t checked.
        </Legend>
        <Legend Icon={WarningIcon}>
            <strong>Limits:</strong> checks read input text only, up to the
            latest 50,000 characters and 25 text parts. They can miss harmful
            content or flag harmless text.
        </Legend>
    </div>
);
