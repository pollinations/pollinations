import { getLogger } from "@logtape/logtape";
import { rewardKey } from "@shared/billing/rewards.ts";
import {
    getInstallationToken,
    githubAppCredentialsFromEnv,
} from "@shared/github/app-auth.ts";
import { graphql, rest } from "@shared/github/client.ts";
import { type SQL, sql } from "drizzle-orm";
import type { QuestDefinition } from "../definitions.ts";
import {
    type QuestCard,
    type QuestDb,
    type QuestEvaluation,
    type QuestEvaluationContext,
    type QuestUser,
    questToCard,
} from "../types.ts";
import legacyRewardLabels from "./legacy-reward-labels.json";
import legacyRewardLinks from "./legacy-reward-links.json";

/**
 * GitHub contribution rewards are checked lazily against GitHub itself. There
 * is no local GitHub mirror and no materialized quest table.
 *
 * Amounts come only from category labels, which only maintainers can add. A
 * PR merged into main earns the higher of the bounty of the community quest
 * issue it closes and its category. A quest's bounty is its category's PR
 * amount. Contributors a maintainer credits as co-authors of the maintainer's
 * merged PR earn the same. Every issue a merged PR closes earns its author its
 * category, also when they fixed it themselves. No label is Solid, 3 or 1.
 * Items closed while exact reward-N labels existed keep those amounts from a
 * frozen snapshot, legacy-reward-labels.json. A PR merged, or an issue fixed, before
 * LOWER_REWARDS_START keeps the old rule: its quest's bounty, else 5 or 2.
 * Both are read from the quest issue: app submissions earn the quest's label,
 * else the default, and quest PRs merged before REWARDS_START earn the quest's
 * label.
 * Security reports arrive privately; once a maintainer publishes the advisory,
 * each credited finder earns the amount for its severity. One published
 * before NEW_ADVISORY_REWARDS_START keeps the old amounts.
 */

const PR_REWARD = 3;
const ISSUE_REPORT_REWARD = 1;
// What a PR merged, or an issue fixed, before LOWER_REWARDS_START earns. Those
// were claimable at the old amounts, so they keep them whenever they are
// checked or claimed.
const EARLY_PR_REWARD = 5;
const EARLY_ISSUE_REPORT_REWARD = 2;
const LOWER_REWARDS_START = "2026-12-16T11:13:50Z";
// Category labels set the reward of a PR or issue. No label pays as Solid;
// reward-solid marks an item as classified.
const CATEGORY_REWARDS = new Map([
    ["reward-helpful", { pr: 0.5, issue: 0.25 }],
    ["reward-solid", { pr: PR_REWARD, issue: ISSUE_REPORT_REWARD }],
    ["reward-substantial", { pr: 10, issue: 3 }],
    ["reward-major", { pr: 25, issue: 7 }],
]);
// The highest category label's amount, or 0 without one.
function categoryLabelReward(
    labels: { name: string }[],
    kind: "pr" | "issue",
): number {
    return Math.max(
        0,
        ...labels.flatMap(
            ({ name }) => CATEGORY_REWARDS.get(name)?.[kind] ?? [],
        ),
    );
}
// The highest category label's amount, else Solid.
const categoryReward = (labels: { name: string }[], kind: "pr" | "issue") =>
    categoryLabelReward(labels, kind) ||
    (kind === "pr" ? PR_REWARD : ISSUE_REPORT_REWARD);
// Exact reward-N labels were replaced by categories. Each closed issue or PR
// that carried one keeps its amount, by number; 0 for any other.
const LEGACY_LABEL_REWARDS = new Map(
    Object.entries(legacyRewardLabels).flatMap(([amount, numbers]) =>
        numbers.map((number) => [number, Number(amount)] as const),
    ),
);
const legacyLabelReward = (number: number) =>
    LEGACY_LABEL_REWARDS.get(number) ?? 0;
const prReward = (mergedAt: string) =>
    mergedAt < LOWER_REWARDS_START ? EARLY_PR_REWARD : PR_REWARD;
const issueReward = (fixedAt: string, labels: { name: string }[]) =>
    fixedAt < LOWER_REWARDS_START
        ? EARLY_ISSUE_REPORT_REWARD
        : categoryReward(labels, "issue");
// The maintainer sets an advisory's severity before publishing it.
const ADVISORY_REWARDS: Record<string, number> = {
    low: 2,
    medium: 7,
    high: 15,
    critical: 30,
};
// What an advisory published before NEW_ADVISORY_REWARDS_START earns. Those
// were claimable at the old amounts, so they keep them whenever they are
// checked or claimed.
const EARLY_ADVISORY_REWARDS: Record<string, number> = {
    low: 2,
    medium: 10,
    high: 25,
    critical: 25,
};
const NEW_ADVISORY_REWARDS_START = "2026-12-16T14:00:00Z";
// PRs merged before this earn the old one-time first-PR reward instead. Same
// date as REWARDS_START in apps/agents/weaver/organizer.py.
const REWARDS_START = "2026-11-05T00:00:00Z";
const ISSUE_REPORT_EXCLUDED_LABELS = new Set([
    "DRAFT-QUEST",
    "APP-SUBMISSION",
    "AUTOMATED",
]);
// Fixed 90-day lookback from launch; later visits must not move the cutoff.
const ISSUE_REPORT_START = Date.parse("2026-06-25T19:45:46Z");
const ISSUE_REPORT_EXCLUDED_TITLE =
    /\[(?:App|Project) Submission\]|^\[Community(?: Model)? Publisher Access\]/i;
const REPO_OWNER = "pollinations";
const REPO_NAME = "pollinations";
const REPO = `${REPO_OWNER}/${REPO_NAME}`;
// An approved app submission can close a quest. The bot opens that catalog PR
// on an auto/app-<issue>- branch and credits the submitter as commit co-author.
// A GitHub user also owns the login "pollinations-ai", so the type must be Bot.
const APP_PUBLISH_BOT = "pollinations-ai";
const APP_PUBLISH_BRANCH = /^auto\/app-\d+-/;
const MAINTAINER_ASSOCIATIONS = ["OWNER", "MEMBER", "COLLABORATOR"];
// Maintainers add this label to a PR whose co-authors were already paid by
// hand, e.g. a fold-in of quest entries that were granted one by one.
const CO_AUTHORS_PAID_LABEL = "CO-AUTHORS-PAID";

// The GitHub App's GraphQL budget is 5,000 points an hour, and listing the
// quest issues takes several queries. The catalog and every user's quest check
// share one copy, fetched at most once per window. When GitHub fails (e.g. rate
// limited), the last copy keeps serving and the next fetch waits a window.
// ponytail: refreshes are not coordinated, so a burst or another location can
// fetch again before the new copy is visible. Move the list to a Durable Object
// if those refreshes exhaust the budget.
const QUEST_ISSUES_CACHE_KEY = "quests:github-issues:v4";
const QUEST_ISSUES_CACHE_MS = 5 * 60 * 1000;

const log = getLogger(["enter", "quests"]);

const CONTRIBUTION_CATEGORY = "contribute" as const;
// Each survey issue form applies its label; responders can rename the title.
// Issue forms can only mark fields required, so the minimum length of the
// written answers (matched by their "### <label>" headings) is checked here.
type Survey = {
    label: string;
    writtenAnswers: string[];
    minWrittenChars: number;
};
const BEE_CENSUS: Survey = {
    label: "BEE-CENSUS",
    // The wishlist heading is the pre-2026-09-29 form.
    writtenAnswers: [
        "What did you last try to build that Pollinations couldn't do?",
        "What would make you pay this month?",
        "🪄 Wishlist — features or models you'd like on Pollinations",
    ],
    minWrittenChars: 60,
};
const HONEY_CENSUS: Survey = {
    label: "HONEY-CENSUS",
    writtenAnswers: [
        "What would make you use Pollinations more?",
        "Which other AI tools or services do you pay for, and what for?",
    ],
    minWrittenChars: 100,
};
// Buying only the smallest pack (2 credits) doesn't qualify for the Honey Census
// or pay a referral.
export const MIN_POLLEN_BOUGHT = 2;

// The catalog id doubles as the old first-PR reward, so accounts that already
// earned it are not paid again.
const mergedPrQuest: QuestDefinition = {
    id: "merged_pr",
    title: "Contribute a pull request",
    description: `Each pull request of yours merged into the Pollinations [repository](https://github.com/${REPO}) earns $${PR_REWARD}. A label on the PR, or on the quest it closes, can set another amount. [Connect GitHub](/account) so we can match your pull requests.`,
    category: CONTRIBUTION_CATEGORY,
    scope: "perUser",
    // Each merged PR is its own reward (github:merged_pr:N), kept on this card.
    repeatable: true,
    rewardAmount: PR_REWARD,
    balanceBucket: "tier",
};

const reportedIssueQuest: QuestDefinition = {
    id: "reported_merged_issue",
    title: "Report an issue that gets fixed",
    description: `[Report a bug](https://github.com/${REPO}/issues/new/choose) or [request a feature](https://github.com/${REPO}/issues/new?template=feature-request.yml) in the Pollinations repository. Each issue of yours closed by a merged PR earns $${ISSUE_REPORT_REWARD}, even if you fix it yourself. A label on the issue can set another amount. App submissions do not count.`,
    category: CONTRIBUTION_CATEGORY,
    scope: "perUser",
    // Each fixed issue is its own reward (github:reported_issue:N).
    repeatable: true,
    rewardAmount: ISSUE_REPORT_REWARD,
    balanceBucket: "tier",
    url: `https://github.com/${REPO}/issues/new/choose`,
};

const securityReportQuest: QuestDefinition = {
    id: "security_report",
    title: "Report a security vulnerability",
    description: `[Report a vulnerability privately](https://github.com/${REPO}/security/advisories/new). We pay only for reports we confirm and fix. When we publish your advisory, you earn $${ADVISORY_REWARDS.low} for low severity, $${ADVISORY_REWARDS.medium} for medium, $${ADVISORY_REWARDS.high} for high, or $${ADVISORY_REWARDS.critical} for critical. Accept GitHub's credit on the advisory to get it.`,
    category: CONTRIBUTION_CATEGORY,
    scope: "perUser",
    // Each published advisory is its own reward (github:advisory:GHSA-…).
    repeatable: true,
    // Severity sets the amount, so the card shows none.
    rewardAmount: 0,
    balanceBucket: "tier",
    url: `https://github.com/${REPO}/security/advisories/new`,
};

const beeCensusQuest: QuestDefinition = {
    id: "bee_census",
    title: "Take the Bee Census",
    description: `Answer a 3-minute [survey](https://github.com/${REPO}/issues/new?template=bee-census.yml) about what you build and what you need. Your two written answers need at least ${BEE_CENSUS.minWrittenChars} characters in total. One response per GitHub account.`,
    category: "community",
    scope: "perUser",
    rewardAmount: 3,
    balanceBucket: "tier",
    url: `https://github.com/${REPO}/issues/new?template=bee-census.yml`,
    // Paused on 2026-09-30 after 55 responses: the form is removed and the
    // card is off the board; answers already given still pay. To reopen,
    // restore .github/ISSUE_TEMPLATE/bee-census.yml and delete this line.
    state: "completed",
};

const honeyCensusQuest: QuestDefinition = {
    id: "honey_census",
    title: "Take the Honey Census",
    description: `For anyone who has topped up more than $${MIN_POLLEN_BOUGHT} in total: answer a 3-minute [survey](https://github.com/${REPO}/issues/new?template=honey-census.yml). Your two written answers need at least ${HONEY_CENSUS.minWrittenChars} characters in total. One response per GitHub account.`,
    category: "community",
    scope: "perUser",
    rewardAmount: 5,
    balanceBucket: "tier",
    url: `https://github.com/${REPO}/issues/new?template=honey-census.yml`,
    // Paused on 2026-10-21 after 183 respondents: the form is removed and the
    // card is off the board; answers already given still pay. To reopen,
    // restore .github/ISSUE_TEMPLATE/honey-census.yml and delete this line.
    state: "completed",
};

// A quest-shaped projection of one community quest issue, computed from GitHub.
type DerivedQuestIssue = {
    issueNumber: number;
    title: string;
    description: string;
    url: string;
    // 0 without a reward label: the quest is off the board, and its PRs merged
    // from REWARDS_START pay the default.
    rewardAmount: number;
    // "completed" issues stay off the open board once assigned or closed.
    // Multi-winner quests are reopened after each merge and stay available.
    state: "available" | "completed";
    rewardPerPr: boolean;
    closingPrs: number[];
    // Earlier merges and app-publish bot PRs are outside the author's PR search.
    historicalPrs: (MergedPr & { githubIds: number[] })[];
};

type GitHubUser = {
    databaseId?: number | null;
};

type ClosingPullRequest = {
    number: number;
    mergedAt: string | null;
    baseRefName: string;
    repository: { nameWithOwner: string };
    title: string;
    url: string;
    headRefName: string;
    author: (GitHubUser & { __typename: string; login: string }) | null;
};

type CommitAuthorsData = {
    repository: Record<
        string,
        {
            commits: {
                nodes: {
                    commit: {
                        authors: { nodes: { user: GitHubUser | null }[] };
                    };
                }[];
            };
        }
    >;
};

type IssueLinks = {
    number: number;
    closedByPullRequestsReferences: Page<ClosingPullRequest>;
    timelineItems: Page<{
        __typename: "ClosedEvent" | "ConnectedEvent" | "DisconnectedEvent";
        closer?: ClosingPullRequest | null;
        source?: ClosingPullRequest;
        subject?: ClosingPullRequest;
    } | null>;
};

type GitHubIssueNode = IssueLinks & {
    state: "OPEN" | "CLOSED";
    title: string;
    url: string;
    body: string | null;
    authorAssociation: string;
    labels: { nodes: { name: string }[] };
    assignees: { nodes: GitHubUser[] };
};

type GitHubPullRequestNode = {
    number: number;
    mergedAt: string | null;
};

type MergedPr = {
    number: number;
    title: string;
    url: string;
    mergedAt: string;
};

type MergedPrNode = MergedPr & {
    author: GitHubUser | null;
    labels: { nodes: { name: string }[] };
};

type CoAuthoredCommitsData = {
    repository: Record<
        string,
        {
            authors: { nodes: { user: GitHubUser | null }[] };
            associatedPullRequests: {
                nodes: (MergedPrNode & {
                    authorAssociation: string;
                    baseRefName: string;
                })[];
            };
        } | null
    >;
};

type PrRewardCandidate = {
    pr: MergedPr;
    closes: number[];
    labels: { name: string }[];
};

type ReportedIssueNode = IssueLinks & {
    title: string;
    url: string;
    createdAt: string;
    author: GitHubUser | null;
    labels: { nodes: { name: string }[] };
    renames: { nodes: { previousTitle: string }[] };
};

type SurveyIssueNode = {
    body: string;
    author: GitHubUser | null;
};

type SearchData<TNode> = {
    search: {
        nodes: TNode[];
    };
};

type Page<T> = {
    nodes: T[];
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
};

const CLOSER_FIELDS = `number mergedAt baseRefName repository{ nameWithOwner }
    title url headRefName author{ __typename login ... on User{ databaseId } }`;
const LINK_FIELDS = `source{ ... on PullRequest{ ${CLOSER_FIELDS} } }
    subject{ ... on PullRequest{ ${CLOSER_FIELDS} } }`;
const LINK_QUERIES = {
    timelineItems: `timelineItems(first:100,itemTypes:[CLOSED_EVENT,CONNECTED_EVENT,DISCONNECTED_EVENT]){
        pageInfo{ hasNextPage endCursor }
        nodes{
            __typename
            ... on ClosedEvent{ closer{ ... on PullRequest{ ${CLOSER_FIELDS} } } }
            ... on ConnectedEvent{ ${LINK_FIELDS} }
            ... on DisconnectedEvent{ ${LINK_FIELDS} }
        }
    }`,
    closedByPullRequestsReferences: `closedByPullRequestsReferences(first:100){
        pageInfo{ hasNextPage endCursor }
        nodes{ ${CLOSER_FIELDS} }
    }`,
};
const ISSUE_LINKS = Object.values(LINK_QUERIES).join("\n");

// Read label membership directly: GitHub search can lag behind a label rename.
// Include closed issues because their merged PRs can still be claimed.
const QUEST_ISSUES_QUERY = `
query QuestIssues($after:String){
  repository(owner:"${REPO_OWNER}",name:"${REPO_NAME}"){
    label(name:"QUEST"){
      issues(first:100,after:$after,orderBy:{field:CREATED_AT,direction:DESC}){
        pageInfo{ hasNextPage endCursor }
        nodes{
          number state title url body authorAssociation
          labels(first:100){ nodes{ name } }
          assignees(first:1){ nodes{ databaseId } }
          ${ISSUE_LINKS}
        }
      }
    }
  }
}`;

// Asked only for app-publish PRs: adding commit authors to the issue query
// multiplies its rate-limit cost about 200 times. One aliased query covers
// every app-publish PR for one point; a query per PR cost a point each.
function commitAuthorsQuery(numbers: number[]): string {
    const pullRequests = numbers.map(
        (number) =>
            `pr${number}:pullRequest(number:${number}){ commits(first:1){ nodes{ commit{ authors(first:5){ nodes{ user{ databaseId } } } } } } }`,
    );
    return `query{ repository(owner:"${REPO_OWNER}",name:"${REPO_NAME}"){ ${pullRequests.join(" ")} } }`;
}

const FIRST_MERGED_PR_QUERY = `
query($query:String!){
  search(query:$query,type:ISSUE,first:1){
    nodes{
      ... on PullRequest{
        number
        mergedAt
      }
    }
  }
}`;

const MERGED_PR_FIELDS = `
        number title url mergedAt author{ ... on User{ databaseId } }
        labels(first:100){ nodes{ name } }`;

const MERGED_PRS_QUERY = `
query($query:String!,$after:String){
  search(query:$query,type:ISSUE,first:100,after:$after){
    pageInfo{ hasNextPage endCursor }
    nodes{ ... on PullRequest{ ${MERGED_PR_FIELDS} } }
  }
}`;

// One aliased query reads the commit authors and pull request of every commit.
function coAuthoredCommitsQuery(shas: string[]): string {
    const commits = shas.map(
        (sha, index) =>
            `c${index}:object(oid:"${sha}"){ ... on Commit{ authors(first:100){ nodes{ user{ databaseId } } } associatedPullRequests(first:1){ nodes{ authorAssociation baseRefName ${MERGED_PR_FIELDS} } } } }`,
    );
    return `query{ repository(owner:"${REPO_OWNER}",name:"${REPO_NAME}"){ ${commits.join(" ")} } }`;
}

const REPORTED_ISSUES_QUERY = `
query($query:String!,$after:String){
  search(query:$query,type:ISSUE,first:100,after:$after){
    pageInfo{ hasNextPage endCursor }
    nodes{
      ... on Issue{
        number title url createdAt author{ ... on User{ databaseId } }
        labels(first:100){ nodes{ name } }
        ${ISSUE_LINKS}
        renames:timelineItems(first:20,itemTypes:[RENAMED_TITLE_EVENT]){
          nodes{ ... on RenamedTitleEvent{ previousTitle } }
        }
      }
    }
  }
}`;

const SURVEY_QUERY = `
query($query:String!){
  search(query:$query,type:ISSUE,first:10){
    nodes{ ... on Issue{ body author{ ... on User{ databaseId } } } }
  }
}`;

async function githubToken(env: CloudflareBindings): Promise<string> {
    if (env.ENVIRONMENT === "test") return "mock_github_auth_token";
    return await getInstallationToken(
        githubAppCredentialsFromEnv(env),
        REPO_OWNER,
    );
}

// Pull a short human description out of the issue body: prefer a Goal/Scope
// section, else compact the whole body. Mirrors the legacy Actions extractor.
function extractDescription(body: string): string {
    const preferred = body.match(
        /(?:^|\n)#{2,4}\s*(?:goal|quest goal|scope|what to build)[^\n]*\n+([\s\S]*?)(?=\n#{2,4}\s|\n---|$)/i,
    );
    if (preferred?.[1]) {
        const section = compactMarkdown(preferred[1]);
        if (section) return truncate(section, 260);
    }
    return truncate(compactMarkdown(body), 260);
}

function compactMarkdown(markdown: string): string {
    return markdown
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[#>*_`~|-]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function truncate(text: string, maxLength: number): string {
    if (text.length <= maxLength) return text;
    return `${text.slice(0, maxLength - 3).trimEnd()}...`;
}

// A merge records the closing PR. For a hand-close or another winner after
// closure, a maintainer links the PR in Development before merging. Only
// the publishing bot controls its own catalog PRs. Other live references
// merely locate PRs in the reviewed historical list.
const legacyLinks: Record<number, number[]> = legacyRewardLinks;
function mergedClosers(issue: IssueLinks) {
    const connected = new Map<number, ClosingPullRequest>();
    const candidates = issue.closedByPullRequestsReferences.nodes.filter(
        (pr) =>
            isAppPublishPr(pr) ||
            legacyLinks[issue.number]?.includes(pr.number),
    );
    for (const event of issue.timelineItems.nodes) {
        if (!event) continue;
        if (event.closer?.mergedAt) candidates.push(event.closer);
        const pr = event.source?.mergedAt ? event.source : event.subject;
        if (pr?.mergedAt && pr.repository.nameWithOwner === REPO) {
            if (event.__typename === "ConnectedEvent")
                connected.set(pr.number, pr);
            else connected.delete(pr.number);
        }
    }
    const merged = new Map<number, ClosingPullRequest & { mergedAt: string }>();
    for (const pr of [...candidates, ...connected.values()]) {
        if (
            pr.mergedAt &&
            pr.baseRefName === "main" &&
            pr.repository.nameWithOwner === REPO
        )
            merged.set(pr.number, { ...pr, mergedAt: pr.mergedAt });
    }
    return [...merged.values()];
}

// A multi-winner quest can outgrow either connection independently.
async function completeLinks(token: string, issues: IssueLinks[]) {
    for (const issue of issues) {
        for (const key of [
            "timelineItems",
            "closedByPullRequestsReferences",
        ] as const) {
            const page = issue[key];
            while (page.pageInfo.hasNextPage) {
                const query = LINK_QUERIES[key].replace(
                    "first:100",
                    "first:100,after:$after",
                );
                const { repository } = await graphql<{
                    repository: { issue: IssueLinks };
                }>(
                    token,
                    `query($after:String){repository(owner:"${REPO_OWNER}",name:"${REPO_NAME}"){
                        issue(number:${issue.number}){ ${query} }
                    }}`,
                    { after: page.pageInfo.endCursor },
                );
                const next = repository.issue[key];
                page.nodes = [
                    ...page.nodes,
                    ...next.nodes,
                ] as typeof page.nodes;
                page.pageInfo = next.pageInfo;
            }
        }
    }

    // A frozen pair stays valid even if GitHub no longer lists the reference.
    const missing = issues.flatMap((issue) =>
        (legacyLinks[issue.number] ?? [])
            .filter(
                (number) =>
                    !issue.closedByPullRequestsReferences.nodes.some(
                        (pr) => pr.number === number,
                    ),
            )
            .map((number) => ({ issue, number })),
    );
    if (!missing.length) return;
    const fields = [...new Set(missing.map(({ number }) => number))].map(
        (number) =>
            `link${number}:pullRequest(number:${number}){ ${CLOSER_FIELDS} }`,
    );
    const { repository } = await graphql<{
        repository: Record<string, ClosingPullRequest | null>;
    }>(
        token,
        `query{repository(owner:"${REPO_OWNER}",name:"${REPO_NAME}"){ ${fields.join(" ")} }}`,
        {},
    );
    for (const { issue, number } of missing) {
        const pr = repository[`link${number}`];
        if (pr) issue.closedByPullRequestsReferences.nodes.push(pr);
    }
}

function isAppPublishPr(pr: ClosingPullRequest): boolean {
    return (
        pr.author?.__typename === "Bot" &&
        pr.author.login === APP_PUBLISH_BOT &&
        APP_PUBLISH_BRANCH.test(pr.headRefName)
    );
}

function githubIds(users: (GitHubUser | null)[]): number[] {
    return users.flatMap((user) =>
        typeof user?.databaseId === "number" ? [user.databaseId] : [],
    );
}

// The commit authors of an app-publish PR are the bot and the submitter; the
// bot has no Pollinations account, so only the submitter can be paid.
async function commitAuthorIds(
    token: string,
    numbers: number[],
): Promise<Map<number, number[]>> {
    if (numbers.length === 0) return new Map();
    const data = await graphql<CommitAuthorsData>(
        token,
        commitAuthorsQuery(numbers),
        {},
    );
    return new Map(
        numbers.map((number) => [
            number,
            githubIds(
                data.repository[`pr${number}`].commits.nodes.flatMap((node) =>
                    node.commit.authors.nodes.map((author) => author.user),
                ),
            ),
        ]),
    );
}

function toDerivedQuestIssue(
    issue: GitHubIssueNode,
    closers: (ClosingPullRequest & { mergedAt: string })[],
    appPublishPayees: Map<number, number[]>,
): DerivedQuestIssue {
    const body = issue.body ?? "";
    const rewardAmount =
        legacyLabelReward(issue.number) ||
        categoryLabelReward(issue.labels.nodes, "pr");
    // Only the published per-merge wording on maintainer-owned quests opts in.
    const rewardPerPr =
        MAINTAINER_ASSOCIATIONS.includes(issue.authorAssociation) &&
        (body.includes(
            "**This quest can have several winners:** every merged PR",
        ) ||
            body.includes(": every merged agent earns the full reward."));
    const historicalPrs = closers.flatMap((pr) => {
        const early = pr.mergedAt < REWARDS_START;
        // Preserve the pre-launch winner set. A reverted close (e.g. #10832)
        // that was never credited must not create a new historical award.
        if (
            early &&
            (!rewardAmount ||
                !issue.closedByPullRequestsReferences.nodes.some(
                    (link) => link.number === pr.number,
                ))
        )
            return [];
        const payees = isAppPublishPr(pr)
            ? (appPublishPayees.get(pr.number) ?? [])
            : early
              ? githubIds([pr.author])
              : [];
        return payees.length
            ? [
                  {
                      number: pr.number,
                      title: pr.title,
                      url: pr.url,
                      mergedAt: pr.mergedAt,
                      githubIds: payees,
                  },
              ]
            : [];
    });
    const state: DerivedQuestIssue["state"] =
        issue.state === "CLOSED" || issue.assignees.nodes.length > 0
            ? "completed"
            : "available";
    return {
        issueNumber: issue.number,
        title: issue.title,
        description: extractDescription(body),
        url: issue.url,
        rewardAmount,
        state,
        rewardPerPr,
        closingPrs: closers.map((pr) => pr.number),
        historicalPrs,
    };
}

async function allPages<T>(
    fetchPage: (after: string | null) => Promise<Page<T>>,
): Promise<T[]> {
    const nodes: T[] = [];
    let after: string | null = null;
    do {
        const page = await fetchPage(after);
        nodes.push(...page.nodes);
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
    } while (after);
    return nodes;
}

function searchAll<T>(
    token: string,
    query: string,
    search: string,
): Promise<T[]> {
    return allPages<T>(async (after) => {
        const data = await graphql<{ search: Page<T> }>(token, query, {
            query: search,
            after,
        });
        return data.search;
    });
}

async function loadQuestIssues(token: string): Promise<DerivedQuestIssue[]> {
    const issues = await allPages<GitHubIssueNode>(async (after) => {
        const data = await graphql<{
            repository: {
                label: { issues: Page<GitHubIssueNode> } | null;
            } | null;
        }>(token, QUEST_ISSUES_QUERY, { after });
        if (!data.repository?.label)
            throw new Error("GitHub QUEST label unavailable");
        return data.repository.label.issues;
    });

    await completeLinks(token, issues);
    // Keep unlabeled quests for idempotency even if a label is added later.
    const quests = issues
        .map((issue) => ({ issue, closers: mergedClosers(issue) }))
        .filter(
            ({ issue, closers }) => issue.state === "OPEN" || closers.length,
        );
    const appPublishPrs = new Set(
        quests.flatMap(({ closers }) =>
            closers.filter(isAppPublishPr).map((pr) => pr.number),
        ),
    );
    const appPublishPayees = await commitAuthorIds(token, [...appPublishPrs]);
    return quests.map(({ issue, closers }) =>
        toDerivedQuestIssue(issue, closers, appPublishPayees),
    );
}

async function cachedQuestIssues(env: CloudflareBindings) {
    const cached = await env.KV.get<{
        issues: DerivedQuestIssue[];
        checkedAt: number;
        fetchedAt: number;
    }>(QUEST_ISSUES_CACHE_KEY, "json");
    if (cached && Date.now() - cached.checkedAt < QUEST_ISSUES_CACHE_MS) {
        return cached;
    }

    let fetchedAt = Date.now();
    let issues: DerivedQuestIssue[];
    try {
        issues = await loadQuestIssues(await githubToken(env));
    } catch (error) {
        if (!cached) throw error;
        log.warn("Serving cached quest issues; GitHub failed: {error}", {
            error,
        });
        issues = cached.issues;
        fetchedAt = cached.fetchedAt;
    }
    const result = { issues, checkedAt: Date.now(), fetchedAt };
    await env.KV.put(QUEST_ISSUES_CACHE_KEY, JSON.stringify(result)).catch(
        (error) =>
            log.warn("Quest issue cache write failed: {error}", { error }),
    );
    return result;
}

// The "[QUEST]" tag GitHub issue titles carry; the card doesn't repeat it.
const QUEST_TAG = /\[(?:POLLEN-)?QUEST\]:?\s*/i;

function toIssueQuestDefinition(issue: DerivedQuestIssue): QuestDefinition {
    return {
        // Keep the issue-derived id stable; per-user reward keys add the
        // immutable GitHub id so each merged PR author can earn it once.
        id: `github:issue:${issue.issueNumber}`,
        title: issue.title.replace(QUEST_TAG, "").trim(),
        description: `Help close this community quest. ${issue.description}`,
        category: CONTRIBUTION_CATEGORY,
        scope: "perUser",
        rewardAmount: issue.rewardAmount || PR_REWARD,
        balanceBucket: "tier",
        url: issue.url,
        state: issue.state,
    };
}

export async function listQuestCards(
    ctx: QuestEvaluationContext,
): Promise<QuestCard[]> {
    const { issues } = await cachedQuestIssues(ctx.env);
    return [
        questToCard(mergedPrQuest),
        questToCard(reportedIssueQuest),
        questToCard(securityReportQuest),
        questToCard(beeCensusQuest),
        questToCard(honeyCensusQuest),
        // A quest shows on the board once it has a reward label.
        ...issues
            .filter((issue) => issue.rewardAmount > 0)
            .map((issue) => questToCard(toIssueQuestDefinition(issue))),
    ];
}

async function reportedIssueProposals(token: string, user: QuestUser) {
    if (!user.githubUsername || user.githubId === null) return [];

    const issues = await searchAll<ReportedIssueNode>(
        token,
        REPORTED_ISSUES_QUERY,
        `repo:${REPO} is:issue is:closed author:${user.githubUsername} updated:>=2026-06-25`,
    );
    await completeLinks(token, issues);
    const proposals: QuestEvaluation["proposals"] = [];
    for (const issue of issues) {
        const isQuest = issue.labels.nodes.some(({ name }) => name === "QUEST");
        if (
            issue.author?.databaseId !== user.githubId ||
            ISSUE_REPORT_EXCLUDED_TITLE.test(issue.title) ||
            // Maintainers can convert a submission into a quest.
            (!isQuest &&
                issue.renames.nodes.some((rename) =>
                    ISSUE_REPORT_EXCLUDED_TITLE.test(rename.previousTitle),
                )) ||
            issue.labels.nodes.some((label) =>
                ISSUE_REPORT_EXCLUDED_LABELS.has(label.name),
            )
        ) {
            continue;
        }
        const closingPullRequests = mergedClosers(issue);
        // Only a merge into this repository after the issue opened fixed it;
        // the first such merge made the reward claimable.
        const fixedAt = closingPullRequests
            .flatMap((pr) =>
                Date.parse(pr.mergedAt) >= Date.parse(issue.createdAt) &&
                Date.parse(pr.mergedAt) >= ISSUE_REPORT_START
                    ? [pr.mergedAt]
                    : [],
            )
            .sort()[0];
        if (!fixedAt) continue;
        // A quest's label is its PR bounty, not the report's reward.
        proposals.push({
            quest: {
                ...reportedIssueQuest,
                id: `github:reported_issue:${issue.number}`,
                title: `Reported issue #${issue.number}: ${issue.title}`,
                url: issue.url,
                rewardAmount:
                    (!isQuest && legacyLabelReward(issue.number)) ||
                    issueReward(fixedAt, isQuest ? [] : issue.labels.nodes),
            },
            userId: user.id,
        });
    }
    return proposals;
}

type PublishedAdvisory = {
    ghsa_id: string;
    summary: string;
    html_url: string;
    severity: string | null;
    published_at: string;
    credits_detailed:
        | { user: { id: number } | null; type: string; state: string }[]
        | null;
};

// Published advisories are public: the app token reads them with metadata
// access only, which GitHub does not document, so a failed read skips only
// these until the next check. Rejected, duplicate and withdrawn ones are not
// listed.
// ponytail: newest 100; page when the repository has more.
async function advisoryProposals(token: string, user: QuestUser) {
    if (user.githubId === null) return [];
    const advisories = await rest<PublishedAdvisory[]>(
        token,
        `/repos/${REPO}/security-advisories?state=published&per_page=100`,
    );
    return advisories.flatMap((advisory) => {
        const rewards =
            advisory.published_at < NEW_ADVISORY_REWARDS_START
                ? EARLY_ADVISORY_REWARDS
                : ADVISORY_REWARDS;
        // An advisory published without a severity pays as low.
        const rewardAmount = rewards[advisory.severity ?? "low"];
        const credited = advisory.credits_detailed?.some(
            (credit) =>
                credit.user?.id === user.githubId &&
                credit.state === "accepted" &&
                (credit.type === "finder" || credit.type === "reporter"),
        );
        if (!rewardAmount || !credited) return [];
        return [
            {
                quest: {
                    ...securityReportQuest,
                    id: `github:advisory:${advisory.ghsa_id}`,
                    title: `Security report ${advisory.ghsa_id}: ${advisory.summary}`,
                    url: advisory.html_url,
                    rewardAmount,
                },
                userId: user.id,
            },
        ];
    });
}

// ponytail: search returns at most 1,000 PRs. They come newest first, so only
// PRs nobody checked for a long time can fall off; page by date if that bites.
async function mergedPrsSinceStart(
    token: string,
    user: QuestUser,
): Promise<MergedPrNode[]> {
    if (!user.githubUsername) return [];
    const prs = await searchAll<MergedPrNode>(
        token,
        MERGED_PRS_QUERY,
        `repo:${REPO} is:pr is:merged base:main author:${user.githubUsername} merged:>=${REWARDS_START} sort:created-desc`,
    );
    return prs.filter((pr) => pr.author?.databaseId === user.githubId);
}

// Maintainers re-land or finish contributors' work and credit them with a
// Co-authored-by trailer. Commit search finds those commits on main;
// its `co-author:` qualifier is undocumented, and an unknown qualifier matches
// nothing. GitHub's parsed commit authors then confirm the GitHub id, as for
// app-publish PRs. App-publish bot PRs have no User author and pay via quests.
// The newest 100 commits; a commit can predate the merge of its PR, so the PR's
// merge date decides. A failed search skips only these until the next check.
// ponytail: one page; page if anyone gets close.
async function coAuthoredPrs(
    token: string,
    user: QuestUser,
): Promise<MergedPrNode[]> {
    const githubId = user.githubId;
    if (!user.githubUsername || githubId === null) return [];
    const search = `repo:${REPO} co-author:${user.githubUsername}`;
    const { items } = await rest<{ items: { sha: string }[] }>(
        token,
        `/search/commits?sort=committer-date&order=desc&per_page=100&q=${encodeURIComponent(search)}`,
    );
    if (items.length === 0) return [];
    const data = await graphql<CoAuthoredCommitsData>(
        token,
        coAuthoredCommitsQuery(items.map(({ sha }) => sha)),
        {},
    );
    return items.flatMap((_, index) => {
        const commit = data.repository[`c${index}`];
        const pr = commit?.associatedPullRequests.nodes[0];
        if (!commit || !pr?.mergedAt) return [];
        const credited = githubIds(
            commit.authors.nodes.map((author) => author.user),
        ).includes(githubId);
        const byMaintainer =
            MAINTAINER_ASSOCIATIONS.includes(pr.authorAssociation) &&
            typeof pr.author?.databaseId === "number" &&
            pr.author.databaseId !== githubId;
        const paidByHand = pr.labels.nodes.some(
            ({ name }) => name === CO_AUTHORS_PAID_LABEL,
        );
        return credited &&
            byMaintainer &&
            !paidByHand &&
            pr.mergedAt >= REWARDS_START &&
            pr.baseRefName === "main"
            ? [pr]
            : [];
    });
}

// The old one-time reward for a first merged PR.
async function hasMergedPr(token: string, user: QuestUser): Promise<boolean> {
    if (!user.githubUsername) return false;
    const data = await graphql<SearchData<GitHubPullRequestNode>>(
        token,
        FIRST_MERGED_PR_QUERY,
        {
            query: `repo:${REPO} is:pr is:merged author:${user.githubUsername} merged:<${REWARDS_START}`,
        },
    );
    return data.search.nodes.some((pr) => pr.mergedAt !== null);
}

async function answeredSurvey(
    token: string,
    user: QuestUser,
    survey: Survey,
): Promise<boolean> {
    if (!user.githubUsername) return false;
    const data = await graphql<SearchData<SurveyIssueNode>>(
        token,
        SURVEY_QUERY,
        {
            query: `repo:${REPO} is:issue author:${user.githubUsername} label:${survey.label}`,
        },
    );
    return data.search.nodes.some(
        (issue) =>
            issue.author?.databaseId === user.githubId &&
            writtenAnswerLength(issue.body, survey) >= survey.minWrittenChars,
    );
}

// Visible characters written under the survey's free-text headings. Invisible
// format characters (e.g. U+200E) and repeated whitespace don't count.
function writtenAnswerLength(body: string, survey: Survey): number {
    let length = 0;
    for (const section of body.split(/^### /m).slice(1)) {
        const [heading, ...answer] = section.split("\n");
        if (survey.writtenAnswers.includes(heading.trim())) {
            length += answer
                .join("\n")
                .replace(/\p{Cf}/gu, "")
                .replace(/\s+/g, " ")
                .trim().length;
        }
    }
    return length;
}

// Total credit the user bought: Stripe checkouts, paid auto top-ups, and Polar
// orders from before Stripe. Credit someone else paid for doesn't count. `userId` is a value or an outer query's column.
// `+status` keeps SQLite on the user_id index; the status index reads every
// paid top-up for each user (up to 280k rows per referral check).
export function pollenBoughtSql(userId: string | SQL): SQL {
    return sql`(
            (SELECT COALESCE(SUM(pollen_credited), 0) FROM stripe_checkout_credits
             WHERE user_id = ${userId} AND payer_user_id IS NULL)
          + (SELECT COALESCE(SUM(amount_usd), 0) FROM stripe_auto_top_up_attempt
             WHERE user_id = ${userId} AND +status = 'paid')
          + (SELECT COALESCE(SUM(pollen_credited), 0) FROM polar_checkout_credits
             WHERE user_id = ${userId}))`;
}

// Old issue rewards keep their GitHub-scoped key after an account is deleted.
function earnedPrRewards(db: QuestDb, userId: string, legacyKeys: string[]) {
    return db.all<{
        quest_id: string | null;
        earned_at: number;
        url: string | null;
    }>(sql`
        SELECT quest_id, earned_at, url FROM rewards
        WHERE user_id = ${userId}
           OR idempotency_key IN (SELECT value FROM json_each(${JSON.stringify(legacyKeys)}))
        ORDER BY earned_at
    `);
}

async function pollenBought(db: QuestDb, userId: string): Promise<number> {
    const [row] = await db.all<{ total: number }>(
        sql`SELECT ${pollenBoughtSql(userId)} AS total`,
    );
    return row?.total ?? 0;
}

export async function evaluateUser(
    ctx: QuestEvaluationContext,
    user: QuestUser,
): Promise<QuestEvaluation> {
    const githubId = user.githubId;
    if (githubId === null) return { proposals: [] };

    const token = await githubToken(ctx.env);
    const [
        { issues, fetchedAt },
        mergedPrs,
        coAuthored,
        mergedPr,
        reportedIssues,
        advisories,
        beeCensus,
        honeyCensus,
    ] = await Promise.all([
        cachedQuestIssues(ctx.env),
        mergedPrsSinceStart(token, user),
        coAuthoredPrs(token, user).catch((error) => {
            log.warn("Co-author commit search failed: {error}", { error });
            return [];
        }),
        hasMergedPr(token, user),
        reportedIssueProposals(token, user),
        advisoryProposals(token, user).catch((error) => {
            log.warn("Security advisory read failed: {error}", { error });
            return [];
        }),
        answeredSurvey(token, user, BEE_CENSUS),
        pollenBought(ctx.db, user.id).then(
            (bought) =>
                bought > MIN_POLLEN_BOUGHT &&
                answeredSurvey(token, user, HONEY_CENSUS),
        ),
    ]);

    // A PR's snapshot amount wins, then the higher of the highest quest
    // bounty and the PR's category.
    const quests = new Map(issues.map((issue) => [issue.issueNumber, issue]));
    const historical = new Map<number, PrRewardCandidate>();
    for (const issue of issues) {
        for (const winner of issue.historicalPrs) {
            if (!winner.githubIds.includes(githubId)) continue;
            const candidate = historical.get(winner.number);
            if (candidate) {
                candidate.closes.push(issue.issueNumber);
            } else {
                historical.set(winner.number, {
                    pr: winner,
                    closes: [issue.issueNumber],
                    labels: [],
                });
            }
        }
    }
    const historicalCandidates = [...historical.values()].filter(({ closes }) =>
        closes.some((number) => quests.get(number)?.rewardPerPr),
    );
    const historicalPrNumbers = new Set(
        historicalCandidates.map(({ pr }) => pr.number),
    );
    const issueProposals = issues
        .filter(
            (issue) =>
                !issue.rewardPerPr &&
                issue.historicalPrs.some(
                    (pr) =>
                        pr.githubIds.includes(githubId) &&
                        !historicalPrNumbers.has(pr.number),
                ),
        )
        .map((issue) => {
            const quest = toIssueQuestDefinition(issue);
            // The user's first eligible merge made it claimable.
            const wonAt = issue.historicalPrs
                .filter(
                    (pr) =>
                        pr.githubIds.includes(githubId) &&
                        !historicalPrNumbers.has(pr.number),
                )
                .map((pr) => pr.mergedAt)
                .sort()[0];
            return {
                mergedAt: wonAt ?? "",
                quest: {
                    ...quest,
                    // App-publish PRs carry no category, so Solid is the
                    // floor from the cutoff.
                    rewardAmount:
                        wonAt && wonAt >= LOWER_REWARDS_START
                            ? Math.max(issue.rewardAmount, PR_REWARD)
                            : issue.rewardAmount ||
                              (wonAt ? prReward(wonAt) : quest.rewardAmount),
                },
                userId: user.id,
            };
        });
    const candidates: PrRewardCandidate[] = [
        // A stale catalog must not permanently record the lower PR amount
        // before GitHub has posted the close event. Allow one refresh window.
        ...[...mergedPrs, ...coAuthored]
            .filter(
                (pr) =>
                    Date.parse(pr.mergedAt) < fetchedAt - QUEST_ISSUES_CACHE_MS,
            )
            .map((pr) => ({
                pr,
                closes: issues
                    .filter((issue) => issue.closingPrs.includes(pr.number))
                    .map((issue) => issue.issueNumber),
                labels: pr.labels.nodes,
            })),
        ...historicalCandidates,
    ];
    const legacyIds = new Set<string>();
    for (const { closes } of candidates) {
        if (!closes.some((number) => quests.get(number)?.rewardPerPr)) continue;
        legacyIds.add(mergedPrQuest.id);
        for (const number of closes) legacyIds.add(`github:issue:${number}`);
    }
    const rewardRows = await earnedPrRewards(
        ctx.db,
        user.id,
        [...legacyIds].map((id) => rewardKey(id, { githubId })),
    );
    const earned = new Map(
        rewardRows.map((row) => [row.quest_id, row.earned_at]),
    );
    const earnedUrls = new Set(
        rewardRows.map((row) => row.url?.split(/[?#]/, 1)[0]),
    );

    // The old one-time reward covers the earliest post-cutoff merge when the
    // author had no pre-cutoff merge. Preserve that credit across the change.
    const firstPr = mergedPr
        ? undefined
        : mergedPrs.reduce<MergedPrNode | undefined>(
              (first, pr) =>
                  first && first.mergedAt <= pr.mergedAt ? first : pr,
              undefined,
          );
    const prProposals = candidates.flatMap(({ pr, closes, labels }) => {
        const prId = `github:merged_pr:${pr.number}`;
        if (
            earned.has(prId) ||
            earnedUrls.has(pr.url) ||
            (pr.number === firstPr?.number && earned.has(mergedPrQuest.id))
        )
            return [];

        const quest = closes
            .flatMap((number) => quests.get(number) ?? [])
            .sort((a, b) => b.rewardAmount - a.rewardAmount)[0];
        const mergedAt = Date.parse(pr.mergedAt) / 1000;
        if (
            closes.some((number) => {
                const earnedAt = earned.get(`github:issue:${number}`);
                // A legacy issue reward has no PR number. It may cover any PR
                // merged when it was recorded, including a still-pending claim.
                return (
                    earnedAt !== undefined &&
                    (!quest?.rewardPerPr || mergedAt <= earnedAt)
                );
            })
        )
            return [];

        // The reward links the PR, so earnedUrls stops it paying again when
        // the issues it closes change after merge.
        const definition =
            quest && !quest.rewardPerPr
                ? { ...toIssueQuestDefinition(quest), url: pr.url }
                : {
                      ...mergedPrQuest,
                      id: prId,
                      title: `Merged PR #${pr.number}: ${pr.title}`,
                      url: pr.url,
                  };
        return [
            {
                mergedAt: pr.mergedAt,
                quest: {
                    ...definition,
                    rewardAmount:
                        legacyLabelReward(pr.number) ||
                        (pr.mergedAt < LOWER_REWARDS_START
                            ? quest?.rewardAmount || EARLY_PR_REWARD
                            : Math.max(
                                  quest?.rewardAmount ?? 0,
                                  categoryReward(labels, "pr"),
                              )),
                },
                userId: user.id,
            },
        ];
    });
    // Oldest merge first: proposals for one quest share its reward id, and the
    // first one recorded keeps its amount, so the merge that made the reward
    // claimable sets it.
    const mergeProposals = [...issueProposals, ...prProposals]
        .sort((a, b) => a.mergedAt.localeCompare(b.mergedAt))
        .map(({ quest, userId }) => ({ quest, userId }));

    return {
        proposals: [
            ...mergeProposals,
            ...reportedIssues,
            ...advisories,
            // The old one-time reward for a PR merged before REWARDS_START.
            ...(mergedPr
                ? [
                      {
                          quest: {
                              ...mergedPrQuest,
                              rewardAmount: EARLY_PR_REWARD,
                          },
                          userId: user.id,
                      },
                  ]
                : []),
            ...(beeCensus ? [{ quest: beeCensusQuest, userId: user.id }] : []),
            ...(honeyCensus
                ? [{ quest: honeyCensusQuest, userId: user.id }]
                : []),
        ],
    };
}
