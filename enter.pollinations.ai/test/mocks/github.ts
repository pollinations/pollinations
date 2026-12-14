import {
    createHonoMockHandler,
    type MockAPI,
} from "@shared/test/mocks/fetch.ts";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";

const REPO = "pollinations/pollinations";

export type MockGithubState = {
    secretScanningPublicKeys: Array<{
        key_identifier: string;
        key: string;
    }>;
    user: {
        id: number;
        login: string;
        name: string;
        email: string;
        avatar_url: string;
        created_at: string;
    };
    questIssues: Array<{
        number: number;
        title: string;
        state: "open" | "closed";
        html_url: string;
        body: string | null;
        authorAssociation?: string;
        created_at: string;
        updated_at: string;
        closed_at: string | null;
        user: { login: string; databaseId?: number | null } | null;
        assignees?: { login: string; databaseId?: number | null }[];
        labels?: Array<{ name: string }>;
        // Reward on the Dev board item, on another project when rewardProject is set.
        reward?: number;
        rewardProject?: string;
        closedByPullRequestsReferences?: Array<{
            number: number;
            mergedAt: string | null;
            repository?: string;
            headRefName?: string;
            baseRefName?: string;
            author: {
                __typename?: string;
                login?: string;
                databaseId?: number | null;
            } | null;
        }>;
        crossReferencedPullRequests?: Array<{
            mergedAt: string | null;
            willCloseTarget: boolean;
            repository?: string;
        }>;
    }>;
    mergedPullRequests: Array<{
        number: number;
        authorLogin: string;
        mergedAt: string;
        // Defaults to mergedAt.
        createdAt?: string;
        authorId?: number;
        base?: string;
        labels?: string[];
        reward?: number;
        rewardProject?: string;
        // An issue number in this repository, or an issue elsewhere.
        closingIssues?: (number | { number: number; repository: string })[];
        authorAssociation?: string;
        // Co-authored-by trailers on the squash commit.
        coAuthors?: { login: string; databaseId: number }[];
    }>;
    // Commit author GitHub ids per PR number, including co-authors.
    commitAuthors: Record<number, number[]>;
    repos: Array<{
        name: string;
        fork?: boolean;
        size?: number;
        stargazers_count?: number;
    }>;
    // Repository security advisories, published or not.
    advisories: Array<{
        ghsa_id: string;
        state: "published" | "triage";
        severity: string | null;
        credits: { id: number; type: string; state: string }[];
    }>;
    requests: Array<{ method: string; path: string; url: string }>;
    failQuestSearch: boolean;
};

const DEV_PROJECT_ID = "PVT_kwDOBS76fs4AwCAM";

// Like GitHub, answer only the fields the query selects.
const selects = (query: string | undefined, fields: string) =>
    (query ?? "").replace(/\s+/g, "").includes(fields);

// GitHub returns null for items on projects the token cannot read.
const projectItems = (
    item: { reward?: number; rewardProject?: string },
    query?: string,
) =>
    selects(
        query,
        'projectItems(first:10){nodes{project{id}fieldValueByName(name:"Reward"){...onProjectV2ItemFieldNumberValue{number}}}}',
    )
        ? {
              nodes:
                  item.reward === undefined
                      ? []
                      : [
                            null,
                            {
                                project: {
                                    id: item.rewardProject ?? DEV_PROJECT_ID,
                                },
                                fieldValueByName: { number: item.reward },
                            },
                        ],
          }
        : undefined;

export function createMockGithub(): MockAPI<MockGithubState> {
    const state: MockGithubState = {
        secretScanningPublicKeys: [],
        user: {
            id: 12345,
            login: "testuser",
            name: "Test User",
            email: "test@example.com",
            avatar_url: "https://avatars.githubusercontent.com/u/12345?v=4",
            created_at: "2018-01-01T00:00:00Z",
        },
        questIssues: [],
        mergedPullRequests: [],
        commitAuthors: {},
        repos: [],
        advisories: [],
        requests: [],
        failQuestSearch: false,
    };

    const pullRequestNode = (
        pr: MockGithubState["mergedPullRequests"][number],
        query?: string,
    ) => ({
        number: pr.number,
        title: `PR ${pr.number}`,
        url: `https://github.com/${REPO}/pull/${pr.number}`,
        ...(selects(query, "createdAt")
            ? { createdAt: pr.createdAt ?? pr.mergedAt }
            : {}),
        mergedAt: pr.mergedAt,
        author: { databaseId: pr.authorId ?? state.user.id },
        labels: {
            nodes: (pr.labels ?? []).map((name) => ({ name })),
        },
        projectItems: projectItems(pr, query),
        closingIssuesReferences: {
            nodes: (pr.closingIssues ?? []).map((issue) =>
                typeof issue === "number"
                    ? { number: issue, repository: { nameWithOwner: REPO } }
                    : {
                          number: issue.number,
                          repository: { nameWithOwner: issue.repository },
                      },
            ),
        },
    });

    const githubAuth = createMiddleware(async (c, next) => {
        const authHeader = c.req.header("Authorization");
        // Real GitHub rejects OAuth client_id/secret Basic auth with 401, so the
        // mock must too — accepting it hid a live 401 behind green tests.
        const isUserToken = authHeader?.includes("mock_github_auth_token");
        if (!isUserToken) {
            return c.json({ message: "Bad credentials" }, 401);
        }
        return await next();
    });
    const trackRequest = createMiddleware(async (c, next) => {
        const url = new URL(c.req.url);
        state.requests.push({
            method: c.req.method,
            path: url.pathname,
            url: c.req.url,
        });
        return await next();
    });

    const githubAPI = new Hono()
        .use("*", trackRequest)
        .get("/meta/public_keys/secret_scanning", (c) =>
            c.json({ public_keys: state.secretScanningPublicKeys }),
        )
        .get("/search/issues", (c) => {
            if (state.failQuestSearch) {
                return c.json({ message: "rate limited" }, 403);
            }
            return c.json({ items: state.questIssues });
        })
        .use("*", githubAuth)
        // Commits named `sha<PR number>`, whatever branch the PR targets.
        .get("/search/commits", (c) => {
            const search = c.req.query("q") ?? "";
            const coAuthor = search.match(/\bco-author:(\S+)/)?.[1];
            const items = state.mergedPullRequests
                .filter((pr) =>
                    pr.coAuthors?.some(({ login }) => login === coAuthor),
                )
                .map((pr) => ({ sha: `sha${pr.number}` }));
            return c.json({ total_count: items.length, items });
        })
        .get(`/repos/${REPO}/security-advisories`, (c) =>
            c.json(
                state.advisories
                    .filter(
                        (advisory) => advisory.state === c.req.query("state"),
                    )
                    .map(({ credits, ...advisory }) => ({
                        ...advisory,
                        summary: `Advisory ${advisory.ghsa_id}`,
                        html_url: `https://github.com/${REPO}/security/advisories/${advisory.ghsa_id}`,
                        credits_detailed: credits.map(({ id, ...credit }) => ({
                            ...credit,
                            user: { id },
                        })),
                    })),
            ),
        )
        .post("/graphql", async (c) => {
            if (state.failQuestSearch) {
                return c.json({ errors: [{ message: "rate limited" }] }, 200);
            }
            const body = (await c.req.json()) as {
                query?: string;
                variables?: {
                    query?: string;
                    after?: string | null;
                };
            };
            // Commit authors arrive as one query with a `pr<number>:` alias
            // per pull request.
            const prNumbers = [
                ...(body.query ?? "").matchAll(/pr(\d+):pullRequest/g),
            ].map((match) => Number(match[1]));
            if (prNumbers.length > 0) {
                const repository = Object.fromEntries(
                    prNumbers.map((prNumber) => [
                        `pr${prNumber}`,
                        {
                            commits: {
                                nodes: [
                                    {
                                        commit: {
                                            authors: {
                                                nodes: (
                                                    state.commitAuthors[
                                                        prNumber
                                                    ] ?? []
                                                ).map((databaseId) => ({
                                                    user: { databaseId },
                                                })),
                                            },
                                        },
                                    },
                                ],
                            },
                        },
                    ]),
                );
                return c.json({ data: { repository } });
            }
            const commits = [
                ...(body.query ?? "").matchAll(
                    /(c\d+):object\(oid:"sha(\d+)"\)/g,
                ),
            ].map((match) => {
                const pr = state.mergedPullRequests.find(
                    ({ number }) => number === Number(match[2]),
                );
                if (!pr) return [match[1], null];
                const authorIds = [
                    pr.authorId ?? state.user.id,
                    ...(pr.coAuthors ?? []).map(({ databaseId }) => databaseId),
                ];
                return [
                    match[1],
                    {
                        authors: {
                            nodes: authorIds.map((databaseId) => ({
                                user: { databaseId },
                            })),
                        },
                        associatedPullRequests: {
                            nodes: [
                                {
                                    ...pullRequestNode(pr, body.query),
                                    authorAssociation:
                                        pr.authorAssociation ?? "CONTRIBUTOR",
                                    baseRefName: pr.base ?? "main",
                                },
                            ],
                        },
                    },
                ];
            });
            if (commits.length > 0) {
                return c.json({
                    data: { repository: Object.fromEntries(commits) },
                });
            }
            const search = body.variables?.query ?? "";
            if (search.includes("is:pr")) {
                const author = search.match(/\bauthor:([^\s]+)/)?.[1];
                const base = search.match(/\bbase:([^\s]+)/)?.[1];
                const mergedFrom = search.match(/\bmerged:>=(\S+)/)?.[1];
                const mergedBefore = search.match(/\bmerged:<(\S+)/)?.[1];
                const nodes = state.mergedPullRequests
                    .filter(
                        (pr) =>
                            (!author || pr.authorLogin === author) &&
                            (!base || (pr.base ?? "main") === base) &&
                            (!mergedFrom ||
                                Date.parse(pr.mergedAt) >=
                                    Date.parse(mergedFrom)) &&
                            (!mergedBefore ||
                                Date.parse(pr.mergedAt) <
                                    Date.parse(mergedBefore)),
                    )
                    .map((pr) => pullRequestNode(pr, body.query));
                return c.json({
                    data: {
                        search: {
                            nodes,
                            pageInfo: { hasNextPage: false, endCursor: null },
                        },
                    },
                });
            }

            const author = search.match(/\bauthor:([^\s]+)/)?.[1];
            const labelName = body.query?.match(
                /\blabel\(name:"([^"]+)"\)/,
            )?.[1];
            const label = labelName ?? search.match(/\blabel:([^\s]+)/)?.[1];
            const issues = state.questIssues.filter(
                (issue) =>
                    (!author || issue.user?.login === author) &&
                    (!label ||
                        issue.labels?.some(({ name }) => name === label)),
            );
            const start = Number(body.variables?.after ?? 0);
            const nodes = issues.slice(start, start + 100).map((issue) => ({
                number: issue.number,
                state: issue.state.toUpperCase(),
                title: issue.title,
                url: issue.html_url,
                createdAt: issue.created_at,
                body: issue.body,
                authorAssociation: issue.authorAssociation ?? "MEMBER",
                author: issue.user
                    ? { databaseId: issue.user.databaseId ?? null }
                    : null,
                assignees: {
                    nodes: (issue.assignees ?? []).map((assignee) => ({
                        login: assignee.login,
                        databaseId: assignee.databaseId ?? null,
                    })),
                },
                labels: { nodes: issue.labels ?? [] },
                projectItems: projectItems(issue, body.query),
                closedByPullRequestsReferences: {
                    nodes: (issue.closedByPullRequestsReferences ?? []).map(
                        (pr) => ({
                            ...pr,
                            title: `PR ${pr.number}`,
                            url: `https://github.com/${REPO}/pull/${pr.number}`,
                            baseRefName: pr.baseRefName ?? "main",
                            repository: {
                                nameWithOwner: pr.repository ?? REPO,
                            },
                        }),
                    ),
                },
                timelineItems: {
                    nodes: (issue.crossReferencedPullRequests ?? []).map(
                        (pullRequest) => ({
                            willCloseTarget: pullRequest.willCloseTarget,
                            source: {
                                mergedAt: pullRequest.mergedAt,
                                repository: {
                                    nameWithOwner:
                                        pullRequest.repository ?? REPO,
                                },
                            },
                        }),
                    ),
                },
            }));
            const next = start + nodes.length;
            const page = {
                nodes,
                pageInfo: {
                    hasNextPage: next < issues.length,
                    endCursor: next < issues.length ? String(next) : null,
                },
            };
            return c.json({
                data: labelName
                    ? { repository: { label: { issues: page } } }
                    : { search: page },
            });
        })
        .get("/user/emails", (c) => {
            return c.json([
                {
                    email: state.user.email,
                    primary: true,
                    verified: true,
                    visibility: "public",
                },
            ]);
        })
        .get("/user", (c) => {
            return c.json(state.user);
        })
        .get("/user/:id", (c) => {
            if (Number(c.req.param("id")) !== state.user.id) {
                return c.json({ message: "Not Found" }, 404);
            }
            return c.json(state.user);
        })
        .get("/users/:login/repos", (c) => {
            if (c.req.param("login") !== state.user.login) {
                return c.json({ message: "Not Found" }, 404);
            }
            const page = Number(c.req.query("page") ?? "1");
            const perPage = Number(c.req.query("per_page") ?? "30");
            const start = (page - 1) * perPage;
            return c.json(state.repos.slice(start, start + perPage));
        });

    // OAuth app (no auth needed)
    const githubOAuth = new Hono().post("/login/oauth/access_token", (c) => {
        return c.json({
            access_token: "mock_github_auth_token",
            token_type: "bearer",
            scope: "read:user user:email",
        });
    });

    const handlerMap = {
        "github.com": createHonoMockHandler(githubOAuth),
        "api.github.com": createHonoMockHandler(githubAPI),
    };

    const reset = () => {
        state.secretScanningPublicKeys = [];
        state.requests = [];
    };

    return {
        state,
        reset,
        handlerMap,
    };
}
