// github_project: GitHub Projects V2. Ported 1:1 from the old Python Polli
// (projects.py, handlers.py tool_github_project). Reads are open to members;
// add/remove/set_status/set_field are admin-only, hidden by the schema filter
// in tools.js and refused again in `run`. Projects need the project token
// (GitHub App or GITHUB_PROJECT_PAT), which `auth.token({ forProjects: true })` supplies.

import { graphqlClient } from "./github-pr.js";
import { ROLES } from "./tools.js";

const ADMIN = ["add", "remove", "set_status", "set_field"];
const ACTIONS = {
    list: ROLES.member,
    view: ROLES.member,
    list_items: ROLES.member,
    get_item: ROLES.member,
    ...Object.fromEntries(ADMIN.map((a) => [a, ROLES.admin])),
};

const PARAMETERS = {
    type: "object",
    properties: {
        action: {
            type: "string",
            enum: Object.keys(ACTIONS),
            description: "Project operation to perform.",
        },
        project_number: {
            type: "integer",
            description:
                "Project number from URL (e.g., 20 from projects/20). NOT required for action='list'",
        },
        issue_number: { type: "integer", description: "Issue number to add/update" },
        status: {
            type: "string",
            description: "Status/column name (e.g., 'Todo', 'In Progress', 'Done')",
        },
        field_name: { type: "string", description: "Custom field name (for set_field)" },
        field_value: { type: "string", description: "Field value to set (for set_field)" },
    },
    required: ["action"],
};

const DESCRIPTION = `GitHub Projects V2 operations.

Actions:
- list: List all org projects
- view: View project board (project_number)
- list_items: List items (project_number, status)
- get_item: Get item details (project_number, issue_number)
- add: Add issue to project (project_number, issue_number) [admin]
- remove: Remove from project (project_number, issue_number) [admin]
- set_status: Update column (project_number, issue_number, status) [admin]
- set_field: Set custom field (project_number, issue_number, field_name, field_value) [admin]`;

const PROJECT_FIELDS = "id number title shortDescription url closed";
const lower = (s) => String(s).toLowerCase();

/**
 * @param {{auth: {token(opts?: {forProjects?: boolean}): Promise<string|null>},
 *   fetch: typeof fetch, config?: {repo?: string}}} deps
 * @returns {import("./tools.js").Tool[]}
 */
export function projectTools({ auth, fetch, config = {} }) {
    const repo = config.repo ?? "pollinations/pollinations";
    const [owner, repoName] = repo.split("/");
    const gql = graphqlClient({ auth, fetch });
    const run = (query, variables) => gql(query, variables, true);

    // Items of one project, to find the item for an issue/PR number.
    const projectItems = (projectNumber) =>
        run(
            `query($org: String!, $number: Int!) { organization(login: $org) { projectV2(number: $number) { id items(first: 100) { nodes { id content { ... on Issue { number } ... on PullRequest { number } } } } } } }`,
            { org: owner, number: projectNumber },
        );

    const find = (project, number) =>
        (project.items?.nodes ?? []).find((n) => n?.content?.number === number)?.id;

    async function contentNode(number) {
        const lookup = async (kind) => {
            const r = await run(
                `query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { ${kind}(number: $number) { id } } }`,
                { owner, repo: repoName, number },
            );
            return r.error ? null : (r.data?.repository?.[kind]?.id ?? null);
        };
        const issue = await lookup("issue");
        if (issue) return { id: issue, type: "issue" };
        const pr = await lookup("pullRequest");
        return pr ? { id: pr, type: "pr" } : null;
    }

    async function add(number, projectNumber) {
        const p = await run(
            "query GetProjectId($org: String!, $number: Int!) { organization(login: $org) { projectV2(number: $number) { id title } } }",
            { org: owner, number: projectNumber },
        );
        if (p.error) return { success: false, error: p.error };
        const projectId = p.data?.organization?.projectV2?.id;
        if (!projectId)
            return {
                success: false,
                error: `Project #${projectNumber} not found or not accessible`,
            };
        const content = await contentNode(number);
        if (!content) return { success: false, error: `Issue/PR #${number} not found` };
        const r = await run(
            "mutation AddToProject($projectId: ID!, $contentId: ID!) { addProjectV2ItemById(input: {projectId: $projectId, contentId: $contentId}) { item { id } } }",
            { projectId, contentId: content.id },
        );
        if (r.error) return { success: false, error: r.error };
        if (r.data?.addProjectV2ItemById?.item) {
            const label = content.type === "pr" ? "PR" : "Issue";
            return {
                success: true,
                number,
                type: content.type,
                project_number: projectNumber,
                message: `Added ${label} #${number} to project #${projectNumber}`,
            };
        }
        return { success: false, error: "Failed to add to project - check permissions" };
    }

    async function list(limit) {
        const shape = (p, level) => ({
            id: p.id,
            number: p.number,
            title: p.title,
            description: p.shortDescription ?? "",
            url: p.url,
            closed: p.closed,
            level,
        });
        const projects = [];
        let orgMore = false;
        let repoMore = false;
        const org = await run(
            `query ListOrgProjects($org: String!, $limit: Int!) { organization(login: $org) { projectsV2(first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${PROJECT_FIELDS} } } } }`,
            { org: owner, limit },
        );
        if (!org.error && org.data?.organization) {
            const c = org.data.organization.projectsV2 ?? {};
            orgMore = Boolean(c.pageInfo?.hasNextPage);
            for (const p of c.nodes ?? []) if (p) projects.push(shape(p, "organization"));
        }
        const rp = await run(
            `query ListRepoProjects($owner: String!, $repo: String!, $limit: Int!) { repository(owner: $owner, name: $repo) { projectsV2(first: $limit, orderBy: {field: UPDATED_AT, direction: DESC}) { pageInfo { hasNextPage } nodes { ${PROJECT_FIELDS} } } } }`,
            { owner, repo: repoName, limit },
        );
        if (!rp.error && rp.data?.repository) {
            const c = rp.data.repository.projectsV2 ?? {};
            repoMore = Boolean(c.pageInfo?.hasNextPage);
            for (const p of c.nodes ?? [])
                if (p && !projects.some((e) => e.number === p.number))
                    projects.push(shape(p, "repository"));
        }
        if (!projects.length)
            return {
                projects: [],
                count: 0,
                message:
                    "No projects found. Either GITHUB_PROJECT_PAT is not set, or the organization has no ProjectV2 boards.",
            };
        return {
            projects,
            count: projects.length,
            requested_per_scope: limit,
            truncated: orgMore || repoMore,
            truncation_note:
                "Organization and repository project lists are each bounded by the requested limit.",
        };
    }

    async function view(projectNumber) {
        const fields =
            "fields(first: 20) { nodes { ... on ProjectV2Field { id name } ... on ProjectV2SingleSelectField { id name options { id name color } } } }";
        const body = `id title shortDescription url closed ${fields}`;
        const org = await run(
            `query GetProjectView($org: String!, $number: Int!) { organization(login: $org) { projectV2(number: $number) { ${body} } } }`,
            { org: owner, number: projectNumber },
        );
        let project = org.error ? null : org.data?.organization?.projectV2;
        if (!project) {
            const rp = await run(
                `query GetRepoProjectView($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { projectV2(number: $number) { ${body} } } }`,
                { owner, repo: repoName, number: projectNumber },
            );
            project = rp.data?.repository?.projectV2;
        }
        if (!project) {
            if (org.error?.includes("GITHUB_PROJECT_PAT"))
                return {
                    error: org.error,
                    hint: "Set GITHUB_PROJECT_PAT env var with a PAT that has 'project' scope",
                };
            if (org.error?.includes("Could not resolve"))
                return {
                    error: `Project #${projectNumber} not found. Ensure GITHUB_PROJECT_PAT is set with a PAT that has 'project' scope.`,
                    hint: "GitHub Apps cannot access ProjectV2 - you need a PAT with 'project' scope",
                };
            return { error: `Project #${projectNumber} not found` };
        }
        const statusField = (project.fields?.nodes ?? []).find(
            (f) => f?.name === "Status" && f.options,
        );
        return {
            title: project.title,
            description: project.shortDescription ?? "",
            url: project.url,
            closed: project.closed,
            status_options: (statusField?.options ?? []).map((o) => ({
                name: o.name,
                color: o.color ?? null,
            })),
        };
    }

    async function listItems(projectNumber, status, limit) {
        const fragment = `title items(first: $limit) { nodes { id content {
  ... on Issue { number title state url labels(first: 3) { nodes { name } } }
  ... on PullRequest { number title state url }
} fieldValues(first: 10) { nodes {
  ... on ProjectV2ItemFieldSingleSelectValue { name field { ... on ProjectV2SingleSelectField { name } } }
  ... on ProjectV2ItemFieldTextValue { text field { ... on ProjectV2Field { name } } }
} } } }`;
        const org = await run(
            `query ListProjectItems($org: String!, $number: Int!, $limit: Int!) { organization(login: $org) { projectV2(number: $number) { ${fragment} } } }`,
            { org: owner, number: projectNumber, limit },
        );
        let project = org.error ? null : org.data?.organization?.projectV2;
        if (!project) {
            const rp = await run(
                `query ListRepoProjectItems($owner: String!, $repo: String!, $number: Int!, $limit: Int!) { repository(owner: $owner, name: $repo) { projectV2(number: $number) { ${fragment} } } }`,
                { owner, repo: repoName, number: projectNumber, limit },
            );
            project = rp.error ? null : rp.data?.repository?.projectV2;
        }
        if (!project) return { error: `Project #${projectNumber} not found` };
        const items = [];
        for (const node of project.items?.nodes ?? []) {
            const content = node?.content;
            if (!content) continue;
            const itemStatus =
                (node.fieldValues?.nodes ?? []).find((fv) => fv?.field?.name === "Status")?.name ??
                null;
            if (status && itemStatus !== status) continue;
            items.push({
                number: content.number,
                title: content.title,
                // Only issues carry labels in the query; the old port's
                // type check always said "pr".
                type: content.labels ? "issue" : "pr",
                state: content.state.toLowerCase(),
                url: content.url,
                status: itemStatus,
                labels: (content.labels?.nodes ?? []).map((l) => l.name),
            });
        }
        return { project: project.title, filter: status ?? null, count: items.length, items };
    }

    async function getItem(projectNumber, number) {
        const r = await listItems(projectNumber, undefined, 100);
        if (r.error) return r;
        const item = r.items.find((i) => i.number === number);
        return item
            ? { item }
            : { error: `Issue #${number} not found in project #${projectNumber}` };
    }

    async function remove(projectNumber, number) {
        const r = await projectItems(projectNumber);
        if (r.error) return { success: false, error: r.error };
        const project = r.data?.organization?.projectV2;
        if (!project) return { success: false, error: `Project #${projectNumber} not found` };
        const id = find(project, number);
        if (!id)
            return {
                success: false,
                error: `Issue #${number} not in project #${projectNumber}`,
            };
        const m = await run(
            "mutation RemoveFromProject($projectId: ID!, $itemId: ID!) { deleteProjectV2Item(input: {projectId: $projectId, itemId: $itemId}) { deletedItemId } }",
            { projectId: project.id, itemId: id },
        );
        if (m.error) return { success: false, error: m.error };
        return m.data?.deleteProjectV2Item
            ? { success: true, message: `Removed #${number} from project #${projectNumber}` }
            : { success: false, error: "Failed to remove item" };
    }

    async function setField(projectNumber, number, fieldName, value, statusOnly) {
        const r = await run(
            `query GetProjectForFieldUpdate($org: String!, $number: Int!) { organization(login: $org) { projectV2(number: $number) { id
  fields(first: 20) { nodes { ... on ProjectV2Field { id name dataType } ... on ProjectV2SingleSelectField { id name options { id name } } } }
  items(first: 100) { nodes { id content { ... on Issue { number } ... on PullRequest { number } } } }
} } }`,
            { org: owner, number: projectNumber },
        );
        if (r.error) return { success: false, error: r.error };
        const project = r.data?.organization?.projectV2;
        if (!project) return { success: false, error: `Project #${projectNumber} not found` };
        const fields = project.fields?.nodes ?? [];
        const target = fields.find(
            (f) =>
                f?.name &&
                lower(f.name) === lower(fieldName) &&
                (!statusOnly || f.options),
        );
        if (!target)
            return {
                success: false,
                error: statusOnly
                    ? "Status field not found in project"
                    : `Field '${fieldName}' not found. Available: ${fields
                          .filter((f) => f?.name)
                          .map((f) => f.name)
                          .join(", ")}`,
            };
        const id = find(project, number);
        if (!id)
            return {
                success: false,
                error: `Issue #${number} not in project #${projectNumber}${statusOnly ? ". Add it first." : ""}`,
            };
        let mutation;
        let variables;
        if (target.options) {
            const option = target.options.find((o) => lower(o.name) === lower(value));
            if (!option)
                return {
                    success: false,
                    error: `${statusOnly ? `Status '${value}'` : `Option '${value}'`} not found. Available: ${target.options.map((o) => o.name).join(", ")}`,
                };
            mutation =
                "mutation UpdateSingleSelect($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { singleSelectOptionId: $optionId }}) { projectV2Item { id } } }";
            variables = { optionId: option.id };
        } else {
            mutation =
                "mutation UpdateTextField($projectId: ID!, $itemId: ID!, $fieldId: ID!, $text: String!) { updateProjectV2ItemFieldValue(input: {projectId: $projectId, itemId: $itemId, fieldId: $fieldId, value: { text: $text }}) { projectV2Item { id } } }";
            variables = { text: value };
        }
        const m = await run(mutation, {
            projectId: project.id,
            itemId: id,
            fieldId: target.id,
            ...variables,
        });
        if (m.error) return { success: false, error: m.error };
        if (!m.data?.updateProjectV2ItemFieldValue)
            return {
                success: false,
                error: statusOnly ? "Failed to update status" : "Failed to update field",
            };
        return {
            success: true,
            message: statusOnly
                ? `Set #${number} status to '${value}'`
                : `Set ${fieldName}='${value}' on #${number}`,
        };
    }

    const handlers = {
        list: (a) => list(a.limit ?? 50),
        view: async (a) => {
            const r = await view(a.project_number);
            return r.error
                ? {
                      error: r.error,
                      not_found: true,
                      hint: "Project doesn't exist. Use action='list' to see available projects.",
                  }
                : r;
        },
        list_items: async (a) => {
            const r = await listItems(a.project_number, a.status, a.limit ?? 50);
            return r.error
                ? {
                      error: r.error,
                      not_found: true,
                      hint: "Project doesn't exist or you don't have access. Don't try other tools - just tell the user.",
                  }
                : r;
        },
        get_item: (a) =>
            a.issue_number
                ? getItem(a.project_number, a.issue_number)
                : { error: "issue_number required for 'get_item' action" },
        add: (a) =>
            a.issue_number
                ? add(a.issue_number, a.project_number)
                : { error: "issue_number (or PR number) required for 'add' action" },
        remove: (a) =>
            a.issue_number
                ? remove(a.project_number, a.issue_number)
                : { error: "issue_number required for 'remove' action" },
        set_status: (a) =>
            a.issue_number && a.status
                ? setField(a.project_number, a.issue_number, "Status", a.status, true)
                : { error: "issue_number and status required for 'set_status' action" },
        set_field: (a) =>
            !a.issue_number || !a.field_name || !a.field_value
                ? {
                      error: "issue_number, field_name, and field_value required for 'set_field' action",
                  }
                : lower(a.field_name) === "status"
                  ? setField(a.project_number, a.issue_number, "Status", a.field_value, true)
                  : setField(a.project_number, a.issue_number, a.field_name, a.field_value, false),
    };

    return [
        {
            name: "github_project",
            description: DESCRIPTION,
            parameters: PARAMETERS,
            actions: ACTIONS,
            async run(args, ctx) {
                const action = String(args.action ?? "").toLowerCase();
                if (ADMIN.includes(action) && ctx.role < ROLES.admin)
                    return {
                        error: `The '${action}' action requires admin permissions. Ask a team member with admin access!`,
                    };
                if (!handlers[action])
                    return {
                        error: `Unknown action: ${action}. Valid: list, view, list_items, get_item, add, remove, set_status, set_field`,
                    };
                if (action !== "list" && !args.project_number)
                    return {
                        error: `project_number required for '${action}' action. Use action='list' to see all projects.`,
                    };
                return handlers[action](args);
            },
        },
    ];
}
