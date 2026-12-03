import {
    Alert,
    Button,
    DialogBody,
    FieldStack,
    InlineLink,
    Input,
    Text,
} from "@pollinations/ui";
import { useId, useRef, useState } from "react";

type AuthError = { code?: string; message?: string; status?: number };

export function factorError(error: AuthError) {
    switch (error.code) {
        case "INVALID_CODE":
        case "INVALID_BACKUP_CODE":
            return "That code didn’t work. Check it and try again.";
        case "INVALID_TWO_FACTOR_COOKIE":
            return "Your sign-in has expired. Start sign-in again.";
        case "SESSION_NOT_FRESH":
        case "SESSION_EXPIRED":
            return "Sign in again before changing two-factor authentication.";
        case "ACCOUNT_TEMPORARILY_LOCKED":
        case "TOO_MANY_ATTEMPTS_REQUEST_NEW_CODE":
            return "Too many attempts. Wait a few minutes before trying again.";
        default:
            return error.status === 429
                ? "Too many attempts. Please try again later."
                : (error.message ??
                      "Couldn’t complete verification. Please try again.");
    }
}

export function TwoFactorCode({
    action,
    dialogStep,
    submitIntent,
    onSubmit,
    allowRecovery = false,
    onCancel,
    cancelLabel = "Cancel",
}: {
    action: string;
    dialogStep?: string;
    submitIntent?: "commit" | "danger";
    onSubmit: (code: string, recovery: boolean) => Promise<void>;
    allowRecovery?: boolean;
    onCancel?: () => void;
    cancelLabel?: string;
}) {
    const [recovery, setRecovery] = useState(false);
    const [code, setCode] = useState("");
    const [error, setError] = useState("");
    const [pending, setPending] = useState(false);
    const formId = useId();
    const inputRef = useRef<HTMLInputElement>(null);
    const submit = (
        <Button
            type="submit"
            form={formId}
            intent={submitIntent}
            disabled={
                pending || (recovery ? !code.trim() : !/^\d{6}$/.test(code))
            }
            aria-busy={pending}
        >
            {action}
        </Button>
    );
    const cancel = onCancel && (
        <Button
            type="button"
            intent="neutral"
            disabled={pending}
            onClick={onCancel}
        >
            {cancelLabel}
        </Button>
    );
    const switchMethod = allowRecovery && (
        <InlineLink
            as="button"
            type="button"
            size="sm"
            tone="quiet"
            disabled={pending}
            onClick={() => {
                setRecovery(!recovery);
                setCode("");
                setError("");
                inputRef.current?.focus();
            }}
        >
            {recovery ? "Use an authenticator code" : "Use a recovery code"}
        </InlineLink>
    );
    const form = (
        <form
            id={formId}
            className="grid gap-3"
            onSubmit={async (event) => {
                event.preventDefault();
                if (pending) return;
                setPending(true);
                setError("");
                try {
                    await onSubmit(code.trim(), recovery);
                } catch (cause) {
                    setError(
                        cause instanceof Error
                            ? cause.message
                            : "Couldn’t complete verification. Please try again.",
                    );
                } finally {
                    setPending(false);
                }
            }}
        >
            <FieldStack
                label={
                    recovery
                        ? "One-time recovery code"
                        : "6-digit authenticator code"
                }
            >
                <Input
                    ref={inputRef}
                    required
                    autoComplete="one-time-code"
                    autoCapitalize="none"
                    spellCheck={false}
                    inputMode={recovery ? "text" : "numeric"}
                    pattern={recovery ? undefined : "[0-9]{6}"}
                    maxLength={recovery ? undefined : 6}
                    disabled={pending}
                    value={code}
                    onChange={(event) => setCode(event.target.value)}
                />
            </FieldStack>
            {error && <Alert intent="danger">{error}</Alert>}
            {dialogStep ? (
                switchMethod
            ) : (
                <div className="flex flex-wrap items-center gap-3">
                    {switchMethod}
                    <div className="ml-auto flex flex-wrap justify-end gap-2">
                        {cancel}
                        {submit}
                    </div>
                </div>
            )}
        </form>
    );
    if (!dialogStep) return form;
    return (
        <DialogBody
            actions={
                <>
                    {cancel}
                    {submit}
                </>
            }
        >
            <Text size="sm" tone="muted">
                {dialogStep}
            </Text>
            {form}
        </DialogBody>
    );
}
