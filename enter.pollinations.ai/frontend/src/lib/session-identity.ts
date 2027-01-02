import type { ClientSession } from "../auth.ts";

// Linked providers share a public profile. Only the session identifies who
// signed in here, including when another device used a different provider.
export function sessionIdentity({ session, user }: ClientSession) {
    const signInProvider =
        session.signInProvider ?? (session.googleVerified ? "google" : null);
    if (signInProvider) {
        // GitHub sync can overwrite the shared profile once GitHub is linked.
        const googleProfile =
            signInProvider === "google" && !user.githubId ? user : null;
        const fallback =
            signInProvider === "github"
                ? user.githubUsername || "GitHub"
                : googleProfile?.name || "Google";
        return {
            signInProvider,
            signInName: session.signInName || fallback,
            signInImage: session.signInImage ?? googleProfile?.image ?? null,
        };
    }
    return {
        signInProvider,
        signInName: user.name || user.githubUsername || user.email,
        signInImage: user.image,
    };
}
