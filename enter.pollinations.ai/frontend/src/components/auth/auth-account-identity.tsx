import { AccountIdentity } from "@pollinations/ui";
import { AccountPollen } from "@pollinations/ui/wallet";
import type { ClientSession } from "../../auth.ts";
import {
    type AccountBalance,
    BALANCE_PATH,
} from "../../hooks/use-account-balance.ts";
import { useOutage } from "../../lib/outage.ts";
import { sessionIdentity } from "../../lib/session-identity.ts";

export function AuthAccountIdentity({
    session,
    balance,
    topUpHref,
    accountHref = "/pollen",
}: {
    session: ClientSession;
    balance?: AccountBalance;
    /** Omit on the top-up page itself. */
    topUpHref?: string;
    accountHref?: string;
}) {
    const { signInName, signInImage } = sessionIdentity(session);
    const outage = useOutage([BALANCE_PATH]);
    return (
        <AccountIdentity
            name={signInName}
            avatarUrl={signInImage}
            dashboardHref={accountHref}
            className="polli:bg-transparent"
            secondaryContent={
                balance ? (
                    <AccountPollen
                        source={{
                            type: "wallet",
                            balances: {
                                paid: balance.packBalance,
                                quest: balance.questPollenRestricted
                                    ? 0
                                    : balance.tierBalance,
                            },
                        }}
                        topUpHref={topUpHref}
                    />
                ) : outage ? (
                    <AccountPollen source={{ type: "unavailable" }} />
                ) : undefined
            }
        />
    );
}
