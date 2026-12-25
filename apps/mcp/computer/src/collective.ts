import type { CredentialProvider } from "just-git";
import {
    getInstallationToken,
    githubAppCredentialsFromEnv,
} from "../../../../shared/github/app-auth.ts";

// Public repository every agent can push to; its GitHub rulesets block force
// pushes and deletions.
export const COLLECTIVE_REPO_URL =
    "https://github.com/pollinations/collective-memory";

// Git over HTTP to the collective repo gets a GitHub App token. `git` runs
// inside the Durable Object, so the token never reaches the shell. Without a
// token (no App secrets, or minting fails) git stays anonymous: clones still
// work, pushes are refused by GitHub.
// just-git passes the remote URL as configured, and GitHub accepts the
// usual spellings (trailing slash, `.git/`, different case, explicit :443,
// www.), so compare the parsed URL instead of the raw string: a spelling
// that reaches GitHub must not silently fall back to anonymous and fail
// the push.
export function isCollectiveMemoryUrl(url: string): boolean {
    try {
        const parsed = new URL(url);
        // `host` keeps an explicit port (`github.com:443`), `hostname` does not.
        const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
        return (
            parsed.protocol === "https:" &&
            host === "github.com" &&
            parsed.pathname
                .replace(/\/+$/, "")
                .replace(/\.git$/i, "")
                .toLowerCase() === "/pollinations/collective-memory"
        );
    } catch {
        return false;
    }
}

export function collectiveCredentials(env: {
    GITHUB_APP_ID?: string;
    GITHUB_APP_PRIVATE_KEY?: string;
}): CredentialProvider {
    return async (url) => {
        if (!isCollectiveMemoryUrl(url)) return null;
        try {
            const token = await getInstallationToken(
                githubAppCredentialsFromEnv(env),
                "pollinations",
                "collective-memory",
            );
            return {
                type: "basic",
                username: "x-access-token",
                password: token,
            };
        } catch {
            console.error("Collective memory authentication failed");
            return null;
        }
    };
}
