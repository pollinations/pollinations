import type { ClientSession } from "../auth.ts";
import type { SignInProvider } from "../hooks/use-social-sign-in.ts";

// Only on this device: the sign-in that last opened an account here, so the
// sign-in screen can point back to it instead of a second account.
const KEY = "pollinations:last-sign-in";

export type LastSignIn = {
    provider: SignInProvider;
    /** The Google email, passed to Google as login_hint. */
    email?: string;
};

export function rememberSignIn({ session, user }: ClientSession): void {
    const provider = session.signInProvider;
    if (provider !== "github" && provider !== "google") return;
    // A verified Google session proves its email is the account's email.
    const email =
        provider === "google" && session.googleVerified
            ? user.email
            : undefined;
    try {
        localStorage.setItem(KEY, JSON.stringify({ provider, email }));
    } catch {
        // Storage can be unavailable (private mode); the hint is optional.
    }
}

// Sign-out keeps the provider badge but drops the email: on a shared device
// the next person shouldn't get it as a hint.
export function forgetSignInEmail(): void {
    const last = lastSignIn();
    if (!last?.email) return;
    try {
        localStorage.setItem(KEY, JSON.stringify({ provider: last.provider }));
    } catch {
        // Nothing stored to clear.
    }
}

export function lastSignIn(): LastSignIn | null {
    try {
        const value = JSON.parse(localStorage.getItem(KEY) ?? "null");
        return value?.provider === "github" || value?.provider === "google"
            ? value
            : null;
    } catch {
        return null;
    }
}
