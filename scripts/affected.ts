import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
import { affected } from "./selection.ts";

const plugins = globSync("plugins/*/package.json")
    .map((file) => file.split("/")[1])
    .sort();
assert.ok(plugins.length && plugins.every((name) => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name)));

function select() {
    if (process.env.GITHUB_REF_TYPE === "tag") {
        const tag = process.env.GITHUB_REF_NAME ?? "";
        const name = tag.replace(/-v\d+\.\d+\.\d+$/, "");
        assert.ok(plugins.includes(name), `Unknown release tag: ${tag}`);
        const pkg = JSON.parse(readFileSync(`plugins/${name}/package.json`, "utf8"));
        assert.equal(tag, `${name}-v${pkg.version}`);
        return [name];
    }
    // On pull requests HEAD is the tested merge commit. Compare it to the base.
    const base = process.env.BASE;
    if (!base || /^0+$/.test(base)) return plugins;
    assert.match(base, /^[a-f0-9]{40}$/);
    const paths = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", base, "HEAD"], {
        encoding: "utf8",
    });
    return affected(plugins, paths.split("\0").filter(Boolean));
}

console.log(`plugins=${JSON.stringify(select())}`);
