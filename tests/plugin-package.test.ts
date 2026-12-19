import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { test } from "vite-plus/test";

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
        assert.ok(read("CHANGELOG.md").split("\n").includes(`## ${pkg.version}`));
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
