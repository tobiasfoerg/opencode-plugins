import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
    globSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [, , command, target = "--all", ...extra] = process.argv;
assert.ok(!extra.length && ["package", "verify", "verify-package"].includes(command), "Expected one plugin or tag");
const plugins = globSync("plugins/*/package.json")
    .map((file) => file.split("/")[1])
    .sort();
assert.ok(plugins.length, "No plugin packages found");
const slug = target.replace(/-v\d+\.\d+\.\d+$/, "");
for (const name of target === "--all" ? plugins : [slug]) {
    assert.ok(plugins.includes(name) && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name), `Unknown plugin: ${name}`);
    run(name);
}

function run(name: string) {
    const root = `plugins/${name}`;
    const read = (file: string) => readFileSync(join(root, file), "utf8");
    const pkg = JSON.parse(read("package.json"));
    assert.equal(pkg.name, `opencode-${name}`);
    assert.equal(pkg.private, true);
    assert.match(pkg.version, /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/);
    const tag = `${name}-v${pkg.version}`;
    assert.ok(target === "--all" || target === name || target === tag, `Expected ${tag}, got ${target}`);
    if (process.env.GITHUB_REF_TYPE === "tag") assert.equal(process.env.GITHUB_REF_NAME, tag);
    const archive = `${tag}.tar.gz`;
    const path = resolve("dist", archive);
    const notes = `dist/${tag}.md`;
    const checksum = () => `${hash("sha256", readFileSync(path))}  ${archive}\n`;
    const test = (script: string, args: string[] = [], env = process.env) =>
        execFileSync("pnpm", ["run", script, ...args], { cwd: root, stdio: "inherit", env });

    if (command === "verify") {
        test("test", [], { ...process.env, COVERAGE_PLUGIN: name });
        if (pkg.scripts["test:tear"] || globSync(`${root}/tests/**/*.tear.ts`).length)
            test("test:tear", ["--seed", "19"]);
        test("package");
    }

    // Keep the release allowlist independent of the package's own file globs.
    const required = ["README.md", "LICENSE", "CHANGELOG.md", "src/*.ts", "src/lib/*.ts"];
    if (pkg.exports["./gui-experimental"]) {
        required.push("src/plugin.toml");
        const manifest = read("src/plugin.toml").split("\n");
        assert.ok(manifest.includes(`version = "${pkg.version}"`), `GUI version must match ${tag}`);
    }
    assert.deepEqual(new Set(pkg.files), new Set(required), "Unexpected package file patterns");
    const files = ["package.json", ...globSync(pkg.files, { cwd: root })].sort();
    assert.ok(files.includes("README.md"), "Missing README.md");
    assert.equal(read("LICENSE"), readFileSync("LICENSE", "utf8"));
    for (const file of Object.values<string>(pkg.exports)) {
        assert.ok(file.startsWith("./") && files.includes(file.slice(2)), `Missing export ${file}`);
    }
    for (const file of files) {
        const source = resolve(root, file);
        assert.ok(lstatSync(source).isFile() && realpathSync(source) === source, `Expected regular file: ${file}`);
    }
    const section = read("CHANGELOG.md")
        .split(/^## /m)
        .find((text) => text.startsWith(`${pkg.version}\n`));
    assert.ok(section && /^- /m.test(section), `Missing changelog entries for ${tag}`);
    const body = section.slice(pkg.version.length).trim() + "\n";
    const entries = files.map((file) => `${name}/${file}`);
    if (command === "package") {
        mkdirSync("dist", { recursive: true });
        execFileSync("tar", ["-czf", path, "-C", "plugins", ...entries], {
            env: { ...process.env, COPYFILE_DISABLE: "1" },
        });
        writeFileSync(`${path}.sha256`, checksum());
        writeFileSync(notes, body);
        console.log(`Packaged ${path}`);
        return;
    }

    assert.equal(readFileSync(notes, "utf8"), body);
    assert.equal(readFileSync(`${path}.sha256`, "utf8"), checksum());
    const listing = (flags: string) => execFileSync("tar", [flags, path], { encoding: "utf8" }).trimEnd().split("\n");
    assert.deepEqual(listing("-tzf").sort(), entries, "Archive file list differs from package");
    assert.ok(
        listing("-tvzf").every((line) => line.startsWith("-")),
        "Expected regular files only",
    );
    const stage = mkdtempSync(join(tmpdir(), "plugin-"));
    try {
        execFileSync("tar", ["-xzf", path, "-C", stage]);
        const extracted = join(stage, name);
        for (const file of files) {
            assert.ok(
                readFileSync(join(extracted, file)).equals(readFileSync(join(root, file))),
                `Changed file: ${file}`,
            );
        }
        if (pkg.scripts["test:live"] || globSync(`${root}/tests/live/*`).length) {
            test("test:live", [], { ...process.env, PLUGIN_DIR: extracted });
        }
        console.log(`Verified ${tag}`);
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}
