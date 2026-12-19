import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vite-plus/test";
import { features, files, schema } from "../generators/plugin/src/template.ts";

test("plugin names stay within a single directory and fit the Rune ID limit", () => {
    for (const name of ["", ".", "../other", "a/b", "A", "two--words", "-abc", "abc-", "a".repeat(65)]) {
        assert.equal(schema.safeParse({ name }).success, false, name);
    }
    assert.ok(schema.safeParse({ name: "a".repeat(64) }).success);
});

test("all feature combinations keep exports, implementations and package metadata in sync", () => {
    const keys = Object.keys(features);
    for (let mask = 0; mask < 2 ** keys.length; mask++) {
        const flags = keys.filter((_, i) => mask & (1 << i));
        const options = schema.parse({ name: "sample-clock", ...Object.fromEntries(flags.map((key) => [key, true])) });
        const result = files(options);
        const pkg = JSON.parse(result["package.json"]);
        const { src, tests } = result;
        const { lib } = src;
        assert.equal(pkg.name, "opencode-sample-clock");
        assert.equal(pkg.private, true);
        assert.equal(result.LICENSE, readFileSync("LICENSE", "utf8"));
        assert.equal(pkg.exports["."], "./src/server.ts");
        for (const part of ["server", "gui", "tui", "rpc"]) {
            const enabled = part === "server" || flags.includes(part);
            assert.equal(`${part}.ts` in src, enabled);
            assert.equal(`${part}.ts` in lib, enabled);
            if (enabled) assert.equal(src[`${part}.ts`], `export { default } from "./lib/${part}.ts";\n`);
        }
        assert.equal("./gui-experimental" in pkg.exports, options.gui);
        assert.equal("./tui" in pkg.exports, options.tui);
        assert.equal("./rpc" in pkg.exports, options.rpc);
        assert.equal("plugin.toml" in src, options.gui);
        assert.equal("tsconfig.json" in src, options.gui);
        assert.equal(pkg.files.includes("src/plugin.toml"), options.gui);
        assert.equal(lib["server.ts"].includes("sample_clock_status"), options.tools);
        assert.equal(lib["server.ts"].includes("ctx.rpc.register"), options.rpc);
        assert.equal("setup.test.ts" in tests, options.tear);
    }
});
