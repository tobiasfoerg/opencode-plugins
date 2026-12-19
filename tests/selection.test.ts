import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { affected } from "../scripts/selection.ts";

test("plugin-only changes select each affected plugin once", () => {
    const paths = ["plugins/b/tests/live/test.mjs", "plugins/a/src/server.ts", "plugins/a/README.md"];
    assert.deepEqual(affected(["a", "b", "c"], paths), ["a", "b"]);
});

test("shared changes, removed plugins and empty diffs verify all plugins", () => {
    const plugins = ["a", "b"];
    for (const path of ["plugins/AGENTS.md", "plugins/removed/package.json", "pnpm-lock.yaml", "scripts/verify.sh"]) {
        assert.deepEqual(affected(plugins, ["plugins/a/src/server.ts", path]), plugins);
    }
    assert.deepEqual(affected(plugins, []), plugins);
});
