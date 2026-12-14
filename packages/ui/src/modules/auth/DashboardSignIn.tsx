import { BrandMark } from "../../primitives/BrandMark.tsx";
import { Button } from "../../primitives/Button.tsx";
import { useColorMode } from "../../primitives/ColorModeToggle.tsx";
import { Eyebrow } from "../../primitives/Eyebrow.tsx";
import { InlineLink } from "../../primitives/InlineLink.tsx";
import {
    ArrowRightIcon,
    CheckIcon,
    GoogleIcon,
    LockIcon,
    RefreshIcon,
} from "../../primitives/icons/index.tsx";
import { Surface } from "../../primitives/Surface.tsx";
import { Heading, Text } from "../../primitives/Typography.tsx";
import { AuthFlowLayout } from "./AuthModal.tsx";
import { PollinationsSignInButton } from "./PollinationsSignInButton.tsx";

const signInErrors = {
    admin_required: {
        title: "Admin access required",
        message:
            "Your Pollinations account does not have admin access. Sign out of Pollinations, then try again with your admin account.",
    },
    team_required: {
        title: "Team access required",
        message:
            "This account doesn't have staging access. Try your Pollinations team account.",
    },
    cancelled: {
        title: "Sign-in cancelled",
        message: "Sign-in was cancelled. You can try again.",
    },
    invalid_state: {
        title: "Sign-in link expired",
        message: "Your Pollinations sign-in link expired. Please try again.",
    },
    unavailable: {
        title: "Couldn’t sign in",
        message:
            "Couldn’t complete your Pollinations sign-in. Please try again.",
    },
} as const;

export function DashboardSignIn({
    appName,
    onSignIn,
    audience = "admin",
    isPending = false,
    sessionError,
    issuer,
}: {
    appName: string;
    /** Presentation only. The Worker enforces access. */
    audience?: "admin" | "team";
    onSignIn: () => void;
    isPending?: boolean;
    sessionError?: string | null;
    /** Only Enter supplies a verified Google email. Team membership is checked on return. */
    issuer?: { email?: string; cancelHref: string; error?: string };
}) {
    // Auth modals carry no theme switch; they follow the saved or system mode.
    useColorMode();
    const code =
        issuer || typeof window === "undefined"
            ? null
            : new URLSearchParams(window.location.search).get("auth_error");
    const error = sessionError
        ? { title: "Couldn’t check your session", message: sessionError }
        : code && Object.hasOwn(signInErrors, code)
          ? signInErrors[code as keyof typeof signInErrors]
          : null;
    const shownError = isPending ? null : error;
    if (audience === "team") {
        const verified = issuer?.email;
        const heading =
            shownError?.title ??
            (verified ? "Open staging?" : issuer ? "Team sign-in" : appName);
        const blocked = shownError === signInErrors.team_required;
        return (
            <Surface
                as="main"
                variant="panel"
                className="polli:flex polli:h-dvh polli:flex-col polli:overflow-y-auto polli:rounded-none polli:bg-brand-accent polli:px-[7%] polli:py-0 polli:text-brand-dark polli:sm:rounded-none polli:sm:px-[7%] polli:sm:py-0"
                style={{
                    backgroundImage:
                        "repeating-linear-gradient(-45deg, currentColor 0 8px, transparent 8px 16px)",
                    backgroundSize: "100% 10px",
                    backgroundRepeat: "no-repeat",
                    backgroundPosition: "bottom",
                }}
            >
                <Text
                    as="header"
                    weight="medium"
                    className="polli:flex polli:items-center polli:justify-between polli:gap-2 polli:border-b-2 polli:border-brand-dark polli:py-6 polli:text-sm polli:text-brand-dark polli:sm:py-8 polli:sm:text-lg"
                >
                    <BrandMark
                        variant="lockup"
                        className="polli:h-7 polli:w-56 polli:max-w-[50%]"
                    />
                    <Text
                        as="span"
                        className="polli:flex polli:items-center polli:gap-1.5 polli:whitespace-nowrap polli:text-sm polli:text-brand-dark polli:sm:text-lg"
                    >
                        <LockIcon className="polli:size-4 polli:sm:size-5" />{" "}
                        Team access
                    </Text>
                </Text>
                <Surface
                    as="section"
                    variant="panel"
                    className="polli:my-auto polli:flex polli:shrink-0 polli:flex-col polli:items-start polli:bg-transparent polli:px-0 polli:pt-12 polli:pb-24 polli:sm:px-0 polli:sm:pt-12 polli:sm:pb-28"
                >
                    <Eyebrow
                        size="page"
                        className="polli:text-brand-dark polli:sm:text-lg"
                    >
                        {verified
                            ? "Google account verified"
                            : "Private environment"}
                    </Eyebrow>
                    <Heading
                        as="h1"
                        size="display"
                        className={
                            shownError || issuer
                                ? "polli:mt-4 polli:font-body polli:text-[clamp(2rem,12vw,6.5rem)] polli:leading-none polli:font-bold polli:tracking-tight polli:text-brand-dark"
                                : "polli:mt-3 polli:font-body polli:text-[clamp(3rem,20vw,10rem)] polli:leading-none polli:font-bold polli:tracking-tight polli:text-brand-dark"
                        }
                    >
                        {heading}
                    </Heading>
                    {verified && (
                        <Text
                            weight="medium"
                            className="polli:mt-6 polli:max-w-full polli:text-brand-dark polli:break-all polli:sm:text-2xl"
                        >
                            <CheckIcon className="polli:mr-2 polli:inline-block polli:size-[1.15em] polli:rounded-full polli:border-2 polli:border-current polli:align-[-0.18em]" />
                            {verified}
                        </Text>
                    )}
                    <Text
                        role={shownError ? "alert" : undefined}
                        className="polli:mt-6 polli:max-w-xl polli:text-balance polli:text-brand-dark polli:sm:text-xl"
                    >
                        {shownError?.message ??
                            (verified
                                ? "You can choose a test account once inside."
                                : issuer
                                  ? "Choose your team Google account to continue to staging."
                                  : "Use your team Google account to access staging.")}
                    </Text>
                    {issuer?.error && (
                        <Text
                            role="alert"
                            className="polli:mt-3 polli:text-brand-dark"
                        >
                            {issuer.error}
                        </Text>
                    )}
                    <Button
                        size="lg"
                        className="polli:mt-9 polli:self-start polli:whitespace-nowrap polli:gap-3 polli:bg-brand-dark polli:font-bold polli:text-ink-50 polli:hover:bg-brand-dark/90 polli:sm:px-8 polli:sm:py-4 polli:sm:text-xl polli:[.dark_&]:text-ink-950"
                        loading={isPending}
                        onClick={
                            sessionError
                                ? () => window.location.reload()
                                : onSignIn
                        }
                    >
                        {isPending ? (
                            "Please wait…"
                        ) : sessionError ? (
                            <>
                                <RefreshIcon className="polli:size-5" /> Reload
                            </>
                        ) : verified ? (
                            <>
                                Open staging{" "}
                                <ArrowRightIcon className="polli:size-6" />
                            </>
                        ) : (
                            <>
                                <GoogleIcon className="polli:size-6 polli:rounded-full polli:bg-ink-50 polli:p-1 polli:[.dark_&]:bg-ink-950" />
                                {shownError
                                    ? "Try again"
                                    : issuer
                                      ? "Sign in with Google"
                                      : "Continue with Google"}
                            </>
                        )}
                    </Button>
                    <InlineLink
                        className="polli:mt-6 polli:text-brand-dark! polli:sm:text-lg"
                        href={
                            issuer?.cancelHref ??
                            (blocked
                                ? "https://enter.pollinations.ai/account"
                                : "https://pollinations.ai")
                        }
                        external={!issuer}
                    >
                        {issuer
                            ? "Cancel"
                            : blocked
                              ? "Open Pollinations Account"
                              : "Go to pollinations.ai"}
                    </InlineLink>
                </Surface>
            </Surface>
        );
    }

    return (
        <AuthFlowLayout
            title={shownError ? shownError.title : `Sign in to ${appName}`}
            description={
                shownError
                    ? undefined
                    : `Use your Pollinations ${audience} account.`
            }
            error={shownError?.message}
            footnote={
                shownError === signInErrors.admin_required ||
                shownError === signInErrors.team_required ? (
                    <InlineLink
                        href="https://enter.pollinations.ai/account"
                        tone="quiet"
                    >
                        Open Pollinations Account
                    </InlineLink>
                ) : undefined
            }
            actions={
                isPending ? (
                    <PollinationsSignInButton isPending>
                        Checking sign-in…
                    </PollinationsSignInButton>
                ) : sessionError ? (
                    <Button
                        icon={<RefreshIcon />}
                        onClick={() => window.location.reload()}
                    >
                        Reload
                    </Button>
                ) : (
                    <PollinationsSignInButton onClick={onSignIn}>
                        {error ? "Try again" : "Sign in with Pollinations"}
                    </PollinationsSignInButton>
                )
            }
        />
    );
}
