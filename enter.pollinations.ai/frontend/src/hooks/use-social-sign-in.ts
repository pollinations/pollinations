import { useState } from "react";
import { authClient } from "../auth.ts";
import { lastSignIn } from "../lib/last-sign-in.ts";

export type SignInProvider = "github" | "google";

export function useSocialSignIn(callbackURL?: string, hintLastUsed = true) {
    const [signingInWith, setSigningInWith] = useState<SignInProvider | null>(
        null,
    );
    const [error, setError] = useState<string | null>(null);
    const [lastUsed] = useState(lastSignIn);

    async function signIn(provider: SignInProvider): Promise<void> {
        setSigningInWith(provider);
        setError(null);
        const { error } = await authClient.signIn.social({
            provider,
            // Absolute, so the staging gate can check where it returns.
            callbackURL: callbackURL
                ? new URL(callbackURL, window.location.href).href
                : window.location.href,
            // Preselects the Google account that last signed in here. Read
            // now, not at mount: a sign-out in another tab drops the email.
            loginHint:
                hintLastUsed && provider === "google"
                    ? lastSignIn()?.email
                    : undefined,
        });
        if (error) {
            setSigningInWith(null);
            setError(
                "We couldn’t sign you in to your Pollinations account. Please try again.",
            );
        }
    }

    return { signingInWith, error, signIn, lastUsed: lastUsed?.provider };
}
