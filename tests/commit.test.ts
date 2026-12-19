import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { validSubject } from "../scripts/commit.ts";

test("commit subjects support optional scopes and breaking changes", () => {
    for (const title of [
        "docs: explain setup",
        "feat(sample-clock): display local time",
        "fix(fallback)!: change the settings format",
        "refactor!: remove legacy entry points",
        "chore(deps-dev): update development dependencies (#8)",
        "ci(deps): update actions/checkout",
    ])
        assert.ok(validSubject(title), title);
});

test("commit subjects require a known type and a description", () => {
    for (const title of [
        "",
        "Update settings",
        "misc: change",
        "Fix: change",
        "fix(): change",
        "fix:no space",
        "fix:  ",
        "fix: one\ntwo",
    ]) {
        assert.equal(validSubject(title), false, title);
    }
});
