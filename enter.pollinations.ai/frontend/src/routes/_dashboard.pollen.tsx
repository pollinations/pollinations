import { Alert, Section, Surface } from "@pollinations/ui";
import { isPollenPackKey, type PollenPackKey } from "@shared/pollen-packs.ts";
import {
    Await,
    createFileRoute,
    redirect,
    useNavigate,
    useRouter,
} from "@tanstack/react-router";
import { Suspense, useDeferredValue } from "react";
import { accountClient, apiClient } from "../api.ts";
import type { DeveloperEarningsRow } from "../components/activity/types.ts";
import {
    CardLoading,
    LoadError,
} from "../components/layout/dashboard-loading.tsx";
import {
    BillingPanel,
    BuyPollenPanel,
    EditOnStripeLink,
    PollenBalance,
} from "../components/pollen";
import { CheckoutConfirmation } from "../components/pollen/checkout-confirmation.tsx";
import { TopUpLinkPanel } from "../components/pollen/top-up-link.tsx";
import { BALANCE_PATH } from "../hooks/use-account-balance.ts";
import { checkoutNotice, checkoutReturnSearch } from "../lib/top-up-search.ts";
import { Route as DashboardRoute, useDashboardRetry } from "./_dashboard.tsx";

export const Route = createFileRoute("/_dashboard/pollen")({
    validateSearch: (
        search: Record<string, unknown>,
    ): ReturnType<typeof checkoutReturnSearch> & {
        pack?: PollenPackKey;
    } => ({
        pack:
            typeof search.pack === "string" && isPollenPackKey(search.pack)
                ? search.pack
                : undefined,
        ...checkoutReturnSearch(search),
    }),
    beforeLoad: ({ context, location }) => {
        if (!context.user && !context.sessionUnavailable) {
            throw redirect({
                to: "/sign-in",
                search: { next: location.href },
            });
        }
    },
    loader: ({ context }) => ({
        // Developer earnings over the last 7 days, split by which balance
        // the spending users paid from.
        earnings: context.user
            ? accountClient.earnings
                  .$get({ query: { days: "7" } })
                  .then(async (r) => {
                      if (!r.ok) return null;
                      const { perEntity } = (await r.json()) as {
                          perEntity: DeveloperEarningsRow[];
                      };
                      return perEntity.reduce(
                          (week, row) => ({
                              paidWeek: week.paidWeek + row.paid_earned,
                              tierWeek: week.tierWeek + row.tier_earned,
                          }),
                          { paidWeek: 0, tierWeek: 0 },
                      );
                  })
                  .catch(() => null)
            : Promise.resolve(null),
        topUpLink: apiClient.stripe["top-up-link"]
            .$get()
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
        billing: apiClient.stripe.billing
            .$get()
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null),
    }),
    component: PollenPage,
});

function PollenPage() {
    const retry = useDashboardRetry("balance");
    const search = Route.useSearch();
    const { pack, session_id: checkoutSessionId } = search;
    // Back from Stripe's page without paying, or it never opened.
    const notice = checkoutNotice(search);
    const navigate = useNavigate({ from: "/pollen" });
    const router = useRouter();
    // Balance and billing both come from loaders; rerun them once credited.
    const reloadWallet = () => void router.invalidate();
    const { balance } = useDeferredValue(DashboardRoute.useLoaderData());
    const { billing, earnings, topUpLink } = useDeferredValue(
        Route.useLoaderData(),
    );

    return (
        <>
            <Section title="Balances">
                <Await
                    promise={balance}
                    fallback={<CardLoading className="h-52 sm:h-56" />}
                >
                    {(balances) =>
                        balances ? (
                            <Await
                                promise={earnings}
                                fallback={<PollenBalance {...balances} />}
                            >
                                {(earnings) => (
                                    <PollenBalance
                                        {...balances}
                                        {...earnings}
                                    />
                                )}
                            </Await>
                        ) : (
                            <LoadError onRetry={retry} paths={[BALANCE_PATH]}>
                                Couldn’t load your balance.
                            </LoadError>
                        )
                    }
                </Await>
            </Section>
            <Section title="Top-up" id="buy-pollen">
                {notice && (
                    <Alert intent={search.checkout_error ? "danger" : "info"}>
                        {notice}
                    </Alert>
                )}
                {checkoutSessionId && (
                    <Surface>
                        <CheckoutConfirmation
                            sessionId={checkoutSessionId}
                            onCredited={reloadWallet}
                            onRetry={() => void navigate({ search: { pack } })}
                        />
                    </Surface>
                )}
                <Suspense fallback={<CardLoading className="h-105 sm:h-64" />}>
                    <Await promise={billing}>
                        {(billingState) => (
                            <BuyPollenPanel
                                initialBilling={billingState}
                                onWalletChange={reloadWallet}
                                initialPack={pack}
                            />
                        )}
                    </Await>
                </Suspense>
            </Section>
            <Section title="Top me up" id="top-me-up">
                <Suspense fallback={<CardLoading className="h-24" />}>
                    <Await promise={topUpLink}>
                        {(link) =>
                            link ? (
                                <TopUpLinkPanel initial={link} />
                            ) : (
                                <LoadError
                                    onRetry={reloadWallet}
                                    paths={["/api/stripe/top-up-link"]}
                                >
                                    Couldn’t load your link.
                                </LoadError>
                            )
                        }
                    </Await>
                </Suspense>
            </Section>
            <Section title="Billing" id="billing" action={<EditOnStripeLink />}>
                <Suspense fallback={<CardLoading className="h-77 sm:h-47" />}>
                    <Await promise={billing}>
                        {(billingState) =>
                            billingState ? (
                                <BillingPanel billing={billingState} />
                            ) : (
                                // Not "none saved": it may well be there.
                                <LoadError
                                    onRetry={reloadWallet}
                                    paths={["/api/stripe/billing"]}
                                >
                                    Couldn’t load your billing details.
                                </LoadError>
                            )
                        }
                    </Await>
                </Suspense>
            </Section>
        </>
    );
}
