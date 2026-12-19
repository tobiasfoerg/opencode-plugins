import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { applicablePattern, bestPattern, expand, expandBounded, matches, validPattern } from "../src/lib/patterns.ts";

const models = [
    { providerID: "a", id: "one", variants: [] },
    { providerID: "a", id: "other/manual", variants: [] },
    { providerID: "b", id: "one", variants: [] },
];

test("validates simple provider/model globs and matches variants by base ref", () => {
    for (const pattern of ["a/one", "a/*", "*/one", "a/other/*"]) assert.equal(validPattern(pattern), true);
    for (const pattern of ["", "a", "/one", "a/", "a/one#fast", "a/?", "a/[one]", "a/*".repeat(90), "a/ x", "a/**"]) {
        assert.equal(validPattern(pattern), false);
    }
    assert.equal(matches("a/*", "a/one#fast"), true);
    assert.equal(matches("a/other/*", "a/other/manual"), true);
    assert.equal(matches("a/*", "b/one"), false);
    assert.equal(matches("*/manual", "a/other/manual"), false);
    assert.equal(matches("*/*free", "a/other/chat-free#high"), true);
});

test("ranks exact and more literal patterns first, with stable tie-breaking", () => {
    assert.equal(bestPattern({ "*/*": [], "a/*": [], "a/one": [] }, "a/one"), "a/one");
    assert.equal(bestPattern({ "a/*": [], "*/one": [] }, "a/one"), "*/one");
    assert.equal(bestPattern({ "*/*": [], "b/*": [] }, "a/one"), "*/*");
    assert.equal(bestPattern({ "a/o*": [], "*/one": [] }, "a/one"), "*/one");
    assert.equal(bestPattern({ "a/other/*": [], "a/*": [] }, "a/other/manual"), "a/other/*");
    assert.equal(bestPattern({ "a/[bad]": [] }, "a/one"), undefined);
});

test("expands only available models into sorted unique base refs", () => {
    assert.deepEqual(expand("a/*", models), ["a/one", "a/other/manual"]);
    assert.deepEqual(expand("*/*", models), ["a/one", "a/other/manual", "b/one"]);
});

test("bounded expansion stops above the limit and keeps sorted matches below it", () => {
    const catalog = Array.from({ length: 5 }, (_, index) => ({
        providerID: "a",
        id: `m${index}`,
        variants: [],
    }));
    assert.deepEqual(expandBounded("*/*", catalog, 5), ["a/m0", "a/m1", "a/m2", "a/m3", "a/m4"]);
    assert.equal(expandBounded("*/*", catalog, 4), undefined);
    assert.deepEqual(expandBounded("z/*", catalog, 0), []);
    assert.deepEqual(expandBounded("a/?", catalog, 16), []);
});

test("provider defaults override the global catch-all when applicable", () => {
    const config = {
        agents: {},
        providers: { c: ["a/one"] },
        cooldownSeconds: 600,
        patterns: { "*/*": [], "a/*": [] },
    };
    assert.equal(applicablePattern(config, "a/one#fast"), "a/*");
    assert.equal(applicablePattern(config, "b/one"), "*/*");
    assert.equal(applicablePattern(config, "c/one"), undefined);
});
