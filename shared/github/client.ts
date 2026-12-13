/** Minimal GitHub API client for GitHub App installation tokens. */

const GITHUB_API = "https://api.github.com";
const USER_AGENT = "pollinations-enter";

/** Run a single GraphQL query. Throws if the response carries `errors`. */
export async function graphql<T>(
    token: string,
    query: string,
    variables: Record<string, unknown>,
): Promise<T> {
    const res = await fetch(`${GITHUB_API}/graphql`, {
        method: "POST",
        headers: {
            Authorization: `token ${token}`,
            "User-Agent": USER_AGENT,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
        throw new Error(`GitHub GraphQL -> ${res.status}: ${await res.text()}`);
    }
    const body = (await res.json()) as { data?: T; errors?: unknown };
    if (body.errors) {
        throw new Error(
            `GitHub GraphQL errors: ${JSON.stringify(body.errors)}`,
        );
    }
    if (!body.data) {
        throw new Error("GitHub GraphQL returned no data");
    }
    return body.data;
}

/** GET a REST endpoint. Throws on a non-OK response. */
export async function rest<T>(token: string, path: string): Promise<T> {
    const res = await fetch(`${GITHUB_API}${path}`, {
        headers: {
            Authorization: `token ${token}`,
            "User-Agent": USER_AGENT,
            Accept: "application/vnd.github+json",
        },
    });
    if (!res.ok) {
        throw new Error(`GitHub ${path} -> ${res.status}: ${await res.text()}`);
    }
    return (await res.json()) as T;
}
