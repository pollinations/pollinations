import {
    Button,
    CopyButton,
    CopyStateIcon,
    RefreshIcon,
    Surface,
    Switch,
} from "@pollinations/ui";
import { AuthModalLoading } from "@pollinations/ui/auth";
import { POLLEN_PACKS, type PollenPackKey } from "@shared/pollen-packs.ts";
import { type FC, useEffect, useState } from "react";
import { apiClient } from "../../api.ts";
import { AuthFlowScreen } from "../auth/auth-flow-screen.tsx";
import { hostedCheckoutHref } from "./pack-checkout-dialog.tsx";
import { PollenPackButtons } from "./pollen-pack-controls.tsx";

const linkClient = apiClient.stripe["top-up-link"];

/** Switch the account's own "Top me up" link on or off, copy it, replace it. */
export const TopUpLinkPanel: FC<{
    initial: { code: string | null; name: string };
}> = ({ initial }) => {
    const [code, setCode] = useState(initial.code);
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);

    async function save(on: boolean): Promise<void> {
        setSaving(true);
        setFailed(false);
        try {
            const response = await (on
                ? linkClient.$post()
                : linkClient.$delete());
            if (!response.ok) throw new Error(String(response.status));
            setCode((await response.json()).code);
        } catch {
            setFailed(true);
        } finally {
            setSaving(false);
        }
    }

    const url = `${window.location.origin}/top-up?for=${code}`;
    return (
        <Surface className="flex flex-col gap-3">
            <div className="flex items-start justify-between gap-4">
                <p className="text-sm">
                    Share a link that lets other people add credit to your
                    account, up to $50 a day. They see your name:{" "}
                    <strong>{initial.name}</strong>.
                </p>
                <Switch
                    ariaLabel="Top me up link"
                    size="md"
                    checked={code !== null}
                    disabled={saving}
                    onChange={(on) => void save(on)}
                />
            </div>
            {code && (
                <div className="flex flex-wrap items-center gap-2">
                    <code className="min-w-0 flex-1 basis-60 truncate text-sm">
                        {url}
                    </code>
                    <CopyButton value={url} variant="button">
                        {(copied) => (
                            <span className="inline-flex items-center gap-2">
                                <CopyStateIcon
                                    copied={copied}
                                    className="h-4 w-4"
                                />
                                Copy link
                            </span>
                        )}
                    </CopyButton>
                    <Button
                        intent="neutral"
                        icon={<RefreshIcon />}
                        disabled={saving}
                        title="The old link stops working"
                        onClick={() => void save(true)}
                    >
                        New link
                    </Button>
                </div>
            )}
            {failed && (
                <p role="alert" className="text-intent-danger-text text-sm">
                    Couldn’t change your link. Please try again.
                </p>
            )}
        </Surface>
    );
};

const LINK_PACKS = POLLEN_PACKS.filter((pack) => pack.amountUsd <= 50);

/** What a signed-in payer sees after opening someone's "Top me up" link. */
export const TopUpLinkPayment: FC<{
    code: string;
    /** The amount chosen before coming back from Stripe. */
    packKey?: PollenPackKey;
    notice?: string;
}> = ({ code, packKey = "p5", notice }) => {
    const [receiver, setReceiver] = useState<
        { name: string; own: boolean } | "off" | "error"
    >();
    const [pack, setPack] = useState(
        LINK_PACKS.find((option) => option.packKey === packKey) ??
            LINK_PACKS[0],
    );

    useEffect(() => {
        let canceled = false;
        linkClient[":code"]
            .$get({ param: { code } })
            .then(async (response) => {
                const result = response.ok
                    ? await response.json()
                    : response.status === 404
                      ? "off"
                      : "error";
                if (!canceled) setReceiver(result);
            })
            .catch(() => {
                if (!canceled) setReceiver("error");
            });
        return () => {
            canceled = true;
        };
    }, [code]);

    if (!receiver) return <AuthModalLoading title="Top-up" />;
    if (typeof receiver === "string" || receiver.own) {
        return (
            <AuthFlowScreen
                footnote="back"
                title="Top-up"
                topUpHref={null}
                description={
                    receiver === "off"
                        ? "This link is switched off. Ask for a new one."
                        : receiver === "error"
                          ? "Couldn’t load this link. Please reload the page."
                          : "This is your own link. Send it to someone who wants to top up your account."
                }
            />
        );
    }
    return (
        <AuthFlowScreen
            footnote="payment"
            size="lg"
            title={`Top up ${receiver.name}`}
            description={`You pay, and the credit goes to ${receiver.name}, not to you. Only pay for someone you know.`}
            error={notice}
            topUpHref={null}
            actions={
                <Button
                    as="a"
                    intent="brand"
                    href={hostedCheckoutHref(
                        pack.packKey,
                        new URLSearchParams({ for: code }).toString(),
                    )}
                >
                    Continue to Stripe
                </Button>
            }
        >
            <PollenPackButtons
                packs={LINK_PACKS}
                selectedAmount={pack.amountUsd}
                onSelect={setPack}
            />
        </AuthFlowScreen>
    );
};
