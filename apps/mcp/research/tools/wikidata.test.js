import assert from "node:assert/strict";
import test from "node:test";
import { wikidataPageUrl } from "./wikidata.js";

test("item links keep the plain /wiki/Q path", () => {
    assert.equal(wikidataPageUrl("Q42"), "https://www.wikidata.org/wiki/Q42");
});

test("property links use the Property namespace", () => {
    assert.equal(
        wikidataPageUrl("P31"),
        "https://www.wikidata.org/wiki/Property:P31",
    );
    assert.equal(
        wikidataPageUrl("P585"),
        "https://www.wikidata.org/wiki/Property:P585",
    );
});

test("lexeme links use the Lexeme namespace", () => {
    assert.equal(
        wikidataPageUrl("L123"),
        "https://www.wikidata.org/wiki/Lexeme:L123",
    );
});

test("form and sense ids stay under their lexeme's page namespace", () => {
    // Forms/senses are not standalone wiki pages; the helper only namespaces
    // top-level properties and lexemes, leaving any other id untouched.
    assert.equal(
        wikidataPageUrl("L123-F1"),
        "https://www.wikidata.org/wiki/L123-F1",
    );
});
