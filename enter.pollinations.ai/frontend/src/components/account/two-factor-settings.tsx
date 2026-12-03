import {
    Alert,
    Button,
    CopyButton,
    CopyField,
    Dialog,
    DialogBody,
    InlineLink,
    LockIcon,
    Section,
    Surface,
    Text,
} from "@pollinations/ui";
import googleAuthenticator from "@pollinations/ui/brand/organizations/google-authenticator.svg";
import protonAuthenticator from "@pollinations/ui/brand/organizations/proton-authenticator.svg";
import { useRef, useState } from "react";
import { renderSVG } from "uqr";
import { authClient } from "../../auth.ts";
import { factorError, TwoFactorCode } from "../auth/two-factor-code.tsx";

// 2FA turns on only at the last step, so every earlier step is safe to leave.
const STEPS = {
    intro: { title: "Before you start" },
    scan: { label: "Step 1 of 3", title: "Scan this code with your app" },
    codes: { label: "Step 2 of 3", title: "Save your recovery codes" },
    verify: { label: "Step 3 of 3", title: "Enter the code from your app" },
} as const;

type Step = keyof typeof STEPS;
type Setup = { totpURI: string; backupCodes: string[] };

export function TwoFactorSettings({ enabled }: { enabled: boolean }) {
    const [step, setStep] = useState<Step | null>(null);
    const [setup, setSetup] = useState<Setup | null>(null);
    const [disabling, setDisabling] = useState(false);
    const [starting, setStarting] = useState(false);
    const [error, setError] = useState("");
    // Closing setup bumps this, so a slow reply cannot reopen the dialog.
    const attempt = useRef(0);

    function closeSetup() {
        attempt.current++;
        setError("");
        setSetup(null);
        setStep(null);
    }

    async function start() {
        setError("");
        // Coming back from a later step keeps the codes already shown.
        if (setup) return setStep("scan");
        setStarting(true);
        const current = ++attempt.current;
        try {
            const result = await authClient.twoFactor.enable({
                method: "totp",
            });
            if (current !== attempt.current) return;
            if (result.error) {
                setError(factorError(result.error));
            } else if (result.data.method === "totp") {
                setSetup(result.data);
                setStep("scan");
            }
        } catch {
            if (current === attempt.current)
                setError("Couldn’t start setup. Please try again.");
        } finally {
            setStarting(false);
        }
    }

    return (
        <Section title="Two-factor authentication (2FA)">
            <Surface className="grid justify-items-start gap-4">
                {disabling ? (
                    <>
                        <Text>
                            Confirm that you want to turn off two-factor
                            authentication for this account.
                        </Text>
                        <TwoFactorCode
                            action="Turn off 2FA"
                            submitIntent="danger"
                            allowRecovery
                            onCancel={() => setDisabling(false)}
                            onSubmit={async (code, recovery) => {
                                const result =
                                    await authClient.twoFactor.disable(
                                        {},
                                        {
                                            headers: {
                                                "X-Pollinations-Factor-Code":
                                                    code,
                                                "X-Pollinations-Factor-Method":
                                                    recovery
                                                        ? "backup"
                                                        : "totp",
                                            },
                                        },
                                    );
                                if (result.error)
                                    throw new Error(factorError(result.error));
                                window.location.reload();
                            }}
                        />
                    </>
                ) : enabled ? (
                    <>
                        <Text>
                            2FA is on. You’ll enter a code from your
                            authenticator app each time you sign in.
                        </Text>
                        <Button
                            intent="danger"
                            onClick={() => setDisabling(true)}
                        >
                            Turn off 2FA
                        </Button>
                    </>
                ) : (
                    <>
                        <Text>
                            2FA is off. Set it up to protect your sign-in with
                            an authenticator code.
                        </Text>
                        <Button
                            className="bg-intent-success-bg-bright/15 text-intent-success-text hover:bg-intent-success-bg-bright/25"
                            onClick={() => setStep("intro")}
                        >
                            Set up 2FA
                        </Button>
                    </>
                )}
            </Surface>
            <footer>
                <Text
                    size="sm"
                    tone="muted"
                    className="flex items-start gap-1.5"
                >
                    <LockIcon
                        className="mt-0.5 h-4 w-4 shrink-0"
                        aria-hidden="true"
                    />
                    <span>
                        2FA helps protect your Pollinations account if someone
                        gains access to your usual sign-in.{" "}
                        <InlineLink
                            size="sm"
                            href="https://ssd.eff.org/module/how-enable-two-factor-authentication"
                        >
                            What is 2FA?
                        </InlineLink>
                    </span>
                </Text>
            </footer>

            <Dialog
                open={step !== null}
                onOpenChange={(open) => !open && closeSetup()}
                size="md"
                contentClassName="[&_.polli-dialog-floating-controls_button]:flex-auto"
                title={step ? STEPS[step].title : undefined}
            >
                {step && (
                    <SetupStep
                        step={step}
                        setup={setup}
                        starting={starting}
                        error={error}
                        setError={setError}
                        onStart={() => void start()}
                        onStep={setStep}
                        onClose={closeSetup}
                    />
                )}
            </Dialog>
        </Section>
    );
}

function SetupStep({
    step,
    setup,
    starting,
    error,
    setError,
    onStart,
    onStep,
    onClose,
}: {
    step: Step;
    setup: Setup | null;
    starting: boolean;
    error: string;
    setError: (error: string) => void;
    onStart: () => void;
    onStep: (step: Step) => void;
    onClose: () => void;
}) {
    const alert = error && <Alert intent="danger">{error}</Alert>;

    if (step === "intro" || !setup)
        return (
            <DialogBody
                actions={
                    <>
                        <Button intent="neutral" onClick={onClose}>
                            Not now
                        </Button>
                        <Button disabled={starting} onClick={onStart}>
                            Get started
                        </Button>
                    </>
                }
            >
                <Text>
                    Open your authenticator app to scan the QR code. If you need
                    an app, choose one below.
                </Text>
                <div className="flex flex-wrap gap-3">
                    <InlineLink
                        className="inline-flex items-center gap-2"
                        href="https://proton.me/authenticator/download"
                    >
                        <img
                            src={protonAuthenticator}
                            alt=""
                            width="20"
                            height="20"
                        />
                        Proton Authenticator
                    </InlineLink>
                    <InlineLink
                        className="inline-flex items-center gap-2"
                        href="https://support.google.com/accounts/answer/1066447"
                    >
                        <img
                            src={googleAuthenticator}
                            alt=""
                            width="20"
                            height="20"
                        />
                        Google Authenticator
                    </InlineLink>
                </div>
                {alert}
            </DialogBody>
        );

    const label = (
        <Text size="sm" tone="muted">
            {STEPS[step].label}
        </Text>
    );

    if (step === "scan")
        return (
            <DialogBody
                actions={
                    <>
                        <Button
                            intent="neutral"
                            onClick={() => onStep("intro")}
                        >
                            Back
                        </Button>
                        <Button onClick={() => onStep("codes")}>
                            Continue
                        </Button>
                    </>
                }
            >
                {label}
                <div className="grid items-center gap-4 sm:grid-cols-[auto_minmax(0,1fr)]">
                    <img
                        width="160"
                        height="160"
                        alt="Scan to add Pollinations to your authenticator"
                        src={`data:image/svg+xml,${encodeURIComponent(renderSVG(setup.totpURI, { border: 4 }))}`}
                    />
                    <Text size="sm">
                        In your authenticator app, choose Add account and point
                        the camera here. A Pollinations.ai entry with a changing
                        6-digit code will appear.
                    </Text>
                </div>
                <Text size="sm" tone="muted">
                    Can’t scan? Type this setup key into the app instead.
                </Text>
                <div className="w-fit min-w-0 max-w-full">
                    <CopyField
                        size="sm"
                        label="Copy setup key"
                        value={
                            new URL(setup.totpURI).searchParams.get("secret") ??
                            ""
                        }
                        onCopied={() => setError("")}
                        onCopyError={() =>
                            setError(
                                "Select the setup key and copy it manually.",
                            )
                        }
                    />
                </div>
                {alert}
            </DialogBody>
        );

    if (step === "codes") {
        const codes = setup.backupCodes.join("\n");
        return (
            <DialogBody
                actions={
                    <>
                        <Button intent="neutral" onClick={() => onStep("scan")}>
                            Back
                        </Button>
                        <Button onClick={() => onStep("verify")}>
                            I’ve saved them
                        </Button>
                    </>
                }
            >
                {label}
                <Text>
                    If you lose access to your authenticator app, enter a
                    recovery code instead. Each works once. Save these codes in
                    a password manager or on paper before you finish setup.
                </Text>
                <Surface className="space-y-3">
                    <ul
                        aria-label="Recovery codes"
                        className="grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-sm leading-6 tabular-nums"
                    >
                        {setup.backupCodes.map((code) => (
                            <li key={code}>
                                <code>{code}</code>
                            </li>
                        ))}
                    </ul>
                    <div className="flex flex-wrap gap-2 border-t border-divider pt-3">
                        <Button
                            as="a"
                            intent="neutral"
                            href={`data:text/plain,${encodeURIComponent(codes)}`}
                            download="pollinations-recovery-codes.txt"
                        >
                            Download codes
                        </Button>
                        <CopyButton
                            variant="button"
                            intent="neutral"
                            value={codes}
                            onCopied={() => setError("")}
                            onCopyError={() =>
                                setError(
                                    "Select the recovery codes and copy them manually.",
                                )
                            }
                        >
                            {(copied) => (copied ? "Copied" : "Copy codes")}
                        </CopyButton>
                    </div>
                </Surface>
                {alert}
            </DialogBody>
        );
    }

    return (
        <TwoFactorCode
            action="Turn on 2FA"
            submitIntent="commit"
            cancelLabel="Back"
            onCancel={() => onStep("codes")}
            onSubmit={async (code) => {
                const result = await authClient.twoFactor.verifyTotp({
                    code,
                });
                if (result.error) throw new Error(factorError(result.error));
                window.location.reload();
            }}
        >
            {(form, actions) => (
                <DialogBody actions={actions}>
                    <Text size="sm" tone="muted">
                        {STEPS.verify.label}
                    </Text>
                    {form}
                </DialogBody>
            )}
        </TwoFactorCode>
    );
}
