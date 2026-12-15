import assert from "node:assert/strict";
import test from "node:test";
import { arxivTools } from "./tools/arxiv.js";

const search = arxivTools[0][3];

const xml = `<feed xmlns:opensearch="http://a9.com/-/spec/opensearch/1.1/" xmlns:arxiv="http://arxiv.org/schemas/atom">
<entry>
<id>http://arxiv.org/abs/1706.03762v5</id>
<title>Attention Is All You Need</title>
<arxiv:primary_category scheme="http://arxiv.org/schemas/atom" term="cs.CL"/>
<category scheme="http://arxiv.org/schemas/atom" term="cs.CL"/>
<category term='cs.LG' scheme="http://arxiv.org/schemas/atom"/>
<summary>Abstract</summary>
</entry>
</feed>`;

test("reads arXiv categories when term is not the first attribute", async (t) => {
    t.mock.method(
        globalThis,
        "fetch",
        async () =>
            new Response(xml, {
                headers: { "Content-Type": "application/atom+xml" },
            }),
    );
    const result = await search({
        query: "attention",
        limit: 1,
        sort: "relevance",
    });
    assert.equal(result.papers[0].primary_category, "cs.CL");
    assert.deepEqual(result.papers[0].categories, ["cs.CL", "cs.LG"]);
});
