import { Switch } from "@pollinations/ui";
import type { localTextLimits } from "@shared/billing/text-limits.ts";
import { useState } from "react";
import { apiClient } from "../../api.ts";
import { config } from "../../config.ts";

type Limits = ReturnType<typeof localTextLimits> & { paidRequestHold: number };

export async function fetchWalletOverflow() {
    if (import.meta.env.MODE !== "development") return null;
    const response = await fetch(`${config.genBaseUrl}/local/wallet-limits`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Could not load wallet limits.");
    const limits: Limits = await response.json();
    if (
        !limits.questConcurrency &&
        !limits.totalConcurrency &&
        !limits.dailyQuestPollen &&
        !limits.paidRequestHold
    )
        return null;
    const preference = await apiClient.local["wallet-overflow"].$get();
    if (!preference.ok)
        throw new Error("Could not load your Paid Pollen preference.");
    return { limits, ...(await preference.json()) };
}

const label = "Use Paid Pollen when Quest limits are reached";

export function WalletOverflow({
    limits,
    enabled,
    questSpentToday,
    paid,
}: {
    limits: Limits;
    enabled: boolean;
    questSpentToday: number;
    paid: { balance: number; available: number; held: number };
}) {
    const [checked, setChecked] = useState(enabled);
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);
    async function save(next: boolean) {
        setSaving(true);
        setFailed(false);
        try {
            const result = await apiClient.local["wallet-overflow"].$patch({
                json: { enabled: next },
            });
            if (!result.ok) throw new Error();
            setChecked((await result.json()).enabled);
        } catch {
            setFailed(true);
        } finally {
            setSaving(false);
        }
    }
    return (
        <div className="mt-3 space-y-2 rounded-lg border border-divider p-3 text-sm">
            <p className="font-semibold">Local trial · Account limits</p>
            {limits.questConcurrency > 0 && (
                <p>
                    Simultaneous text requests using Quest Pollen:{" "}
                    {limits.questConcurrency}
                </p>
            )}
            {limits.totalConcurrency > 0 && (
                <p>
                    Simultaneous text requests across both balances:{" "}
                    {limits.totalConcurrency}
                </p>
            )}
            {limits.dailyQuestPollen > 0 && (
                <p>
                    Quest Pollen spent today: {questSpentToday} of{" "}
                    {limits.dailyQuestPollen}. Resets at 00:00 UTC.
                </p>
            )}
            {limits.paidRequestHold > 0 && (
                <div className="space-y-1">
                    <p>
                        Paid Pollen: {paid.balance} balance · {paid.held} held ·{" "}
                        {paid.available} available
                    </p>
                    <p>
                        Each request funded by Paid Pollen reserves at least{" "}
                        {limits.paidRequestHold.toFixed(2)} Pollen while it
                        runs. Higher-priced models and larger requests can
                        require more. Work with no known maximum uses the
                        minimum hold. The final charge follows actual usage and
                        can take your Paid balance below zero. Unused funds
                        become available again.
                    </p>
                </div>
            )}
            {(limits.questConcurrency > 0 || limits.dailyQuestPollen > 0) && (
                <div>
                    <div className="flex items-center justify-between gap-3">
                        <span>{label}</span>
                        <Switch
                            ariaLabel={label}
                            checked={checked}
                            onChange={save}
                            disabled={saving}
                            size="sm"
                        />
                    </div>
                    <p className="text-xs text-theme-text-muted">
                        When enabled, eligible requests can use your Paid
                        balance after a Quest limit is reached. Quest-only keys
                        still use Quest Pollen exclusively.
                    </p>
                </div>
            )}
            {failed && (
                <p role="alert">Couldn’t save your preference. Try again.</p>
            )}
        </div>
    );
}
