import { Switch } from "@pollinations/ui";
import type { localTextLimits } from "@shared/billing/text-limits.ts";
import { useState } from "react";
import { apiClient } from "../../api.ts";
import { config } from "../../config.ts";

type Limits = ReturnType<typeof localTextLimits>;

export async function fetchWalletOverflow() {
    if (import.meta.env.MODE !== "development") return null;
    const response = await fetch(`${config.genBaseUrl}/local/wallet-limits`);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error("Could not load wallet limits.");
    const limits: Limits = await response.json();
    if (
        !limits.questConcurrency &&
        !limits.totalConcurrency &&
        !limits.dailyQuestPollen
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
}: {
    limits: Limits;
    enabled: boolean;
    questSpentToday: number;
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
            <p className="font-semibold">Account limits</p>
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
            {(limits.questConcurrency > 0 || limits.dailyQuestPollen > 0) && (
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
            )}
            {failed && (
                <p role="alert">Couldn’t save your preference. Try again.</p>
            )}
        </div>
    );
}
