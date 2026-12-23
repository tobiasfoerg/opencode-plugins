import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { test } from "vite-plus/test";
import { releaseNotes } from "../scripts/selection.ts";

test("release manifest tracks registered plugin versions independently", () => {
    const config = JSON.parse(readFileSync("release-please-config.json", "utf8"));
    const versions = JSON.parse(readFileSync(".release-please-manifest.json", "utf8"));
    assert.deepEqual(Object.keys(config.packages).sort(), Object.keys(versions).sort());
    for (const [path, version] of Object.entries(versions)) {
        assert.match(path, /^plugins\/[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
        const pkg = JSON.parse(readFileSync(`${path}/package.json`, "utf8"));
        assert.equal(version, pkg.version);
        assert.equal(config.packages[path].component, basename(path));
        if (pkg.exports["./gui-experimental"]) {
            assert.ok(
                config.packages[path]["extra-files"].some(
                    (file: { type: string; path: string; jsonpath: string }) =>
                        file.type === "toml" && file.path === "src/plugin.toml" && file.jsonpath === "$.version",
                ),
            );
        }
    }
});

test("package notes isolate linked releases, preserve legacy notes and reject mismatches", () => {
    const heading = (v: string) =>
        `[${v}](https://github.com/tobiasfoerg/opencode-plugins/compare/demo-v0.1.0...demo-v${v}) (2026-12-23)`;
    const log = `## Unreleased\n- Later\n### ${heading("0.2.1")}\n* Fix\n## ${heading("0.2.0")}\n### Features\n* Add\n## 0.1.0\n- Initial\n`;
    assert.equal(releaseNotes(log, "demo", "0.2.1"), "- Fix\n");
    assert.equal(releaseNotes(log, "demo", "0.2.0"), "### Features\n- Add\n");
    assert.equal(releaseNotes(log, "demo", "0.1.0"), "- Initial\n");
    assert.equal(releaseNotes(log, "other", "0.2.1"), undefined);
    assert.equal(releaseNotes(log.replace("* Fix", ""), "demo", "0.2.1"), undefined);
    assert.equal(releaseNotes(log + log, "demo", "0.2.1"), undefined);
});

for (const path of globSync("plugins/*/package.json")) {
    const root = dirname(path);
    const slug = basename(root);
    test(`${slug}: package, changelog and GUI metadata agree`, () => {
        const read = (file: string) => readFileSync(`${root}/${file}`, "utf8");
        const pkg = JSON.parse(read("package.json"));
        assert.equal(pkg.name, `opencode-${slug}`);
        assert.equal(pkg.private, true);
        assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
        assert.ok(read("README.md").trim());
        assert.equal(read("LICENSE"), readFileSync("LICENSE", "utf8"));
        assert.ok(releaseNotes(read("CHANGELOG.md"), slug, pkg.version));
        const files = globSync(pkg.files, { cwd: root });
        const required = ["README.md", "LICENSE", "CHANGELOG.md", ...globSync("src/**/*.ts", { cwd: root })];
        for (const file of required) assert.ok(files.includes(file), `Missing package file: ${file}`);
        for (const file of files) {
            assert.ok(required.includes(file) || file === "src/plugin.toml", `Unexpected package file: ${file}`);
        }
        for (const script of ["test", "verify", "package"]) assert.ok(pkg.scripts[script], `Missing script: ${script}`);
        for (const [key, file] of Object.entries<string>(pkg.exports)) {
            const expected =
                key === "." ? "server.ts" : key === "./gui-experimental" ? "plugin.toml" : `${key.slice(2)}.ts`;
            assert.equal(file, `./src/${expected}`);
            assert.ok(files.includes(file.slice(2)), `Missing package file: ${file}`);
        }
        if (pkg.exports["./gui-experimental"]) {
            const manifest = read("src/plugin.toml").split("\n");
            for (const line of [`id = "${slug}"`, `version = "${pkg.version}"`, `entry = "gui.ts"`]) {
                assert.ok(manifest.includes(line), `Expected ${line} in src/plugin.toml`);
            }
        }
    });
}
