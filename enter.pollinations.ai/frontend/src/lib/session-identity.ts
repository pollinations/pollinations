import type { ClientSession } from "../auth.ts";

// Linked providers share a public profile. Only the session identifies who
// signed in here, including when another device used a different provider.
export function sessionIdentity({ session, user }: ClientSession) {
    const signInProvider =
        session.signInProvider ?? (session.googleVerified ? "google" : null);
    if (signInProvider) {
        const fallback =
            signInProvider === "github"
                ? user.githubUsername || "GitHub"
                : "Google";
        return {
            signInProvider,
            signInName: session.signInName || fallback,
            signInImage: session.signInImage ?? null,
        };
    }
    return {
        signInProvider,
        signInName: user.name || user.githubUsername || user.email,
        signInImage: user.image,
    };
}
