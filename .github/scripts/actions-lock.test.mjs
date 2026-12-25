import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { parse } from "yaml";

const read = async (path) =>
    parse(await readFile(new URL(`../../${path}`, import.meta.url), "utf8"));

// GitHub refuses to start a workflow whose action references differ from its
// entry in actions.lock, which otherwise only shows up at the next release.
test("actions.lock lists exactly the actions its workflows use", async () => {
    const lock = await read(".github/workflows/actions.lock");
    const workflows = Object.entries(lock.workflows);
    assert.ok(workflows.length > 0, "actions.lock lists no workflows");
    for (const [path, locked] of workflows) {
        const { jobs } = await read(path);
        const used = Object.values(jobs)
            .flatMap((job) => [job, ...(job.steps ?? [])])
            .map((step) => step.uses)
            .filter((uses) => uses && !uses.startsWith("./"));
        assert.deepEqual(
            [...locked].sort(),
            [...new Set(used)].sort(),
            `${path} and actions.lock disagree. Run \`gh actions-lock\`.`,
        );
        for (const uses of locked)
            assert.ok(lock.dependencies[uses], `${uses} has no locked commit`);
    }
});
