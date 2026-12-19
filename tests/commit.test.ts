import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "vite-plus/test";

function lint(input: string) {
    const result = spawnSync("pnpm", ["exec", "commitlint"], { input, encoding: "utf8" });
    if (result.error) throw result.error;
    return { status: result.status, output: result.stdout + result.stderr };
}

test("commitlint accepts scoped breaking changes", () => {
    const result = lint(
        "feat(sample-clock)!: change the timezone format\n\nBREAKING CHANGE: use IANA timezone names.\n",
    );
    assert.equal(result.status, 0, result.output);
});

test("commitlint rejects unsupported types and plain version titles", () => {
    for (const [input, rule] of [
        ["misc: change settings", "type-enum"],
        ["v1.2.3", "type-empty"],
    ]) {
        const result = lint(input);
        assert.notEqual(result.status, 0);
        assert.ok(result.output.includes(rule), result.output);
    }
});
