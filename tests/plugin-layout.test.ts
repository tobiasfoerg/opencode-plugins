import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { test } from "vite-plus/test";

const packages = globSync("plugins/*/package.json").map((path) => ({
    root: dirname(path),
    manifest: JSON.parse(readFileSync(path, "utf8")),
}));

for (const { root, manifest } of packages) {
    test(`${root}: public entries only re-export implementations`, () => {
        const entries = globSync("src/*.ts", { cwd: root });
        const implementations = new Set(globSync("src/lib/*.ts", { cwd: root }));
        const exported = new Set(Object.values<string>(manifest.exports));
        if (exported.delete("./src/plugin.toml")) exported.add("./src/gui.ts");
        assert.ok(entries.length > 0);
        assert.deepEqual(new Set(entries.map((file) => `./${file}`)), exported);
        for (const entry of entries) {
            const path = `${root}/${entry}`;
            const file = parseSync(path, readFileSync(path, "utf8"));
            assert.deepEqual(file.errors, []);
            assert.ok(file.program.body.length, `Empty entry: ${path}`);
            for (const node of file.program.body) {
                assert.ok(node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration", path);
                assert.ok(node.source, `Expected a re-export in ${path}`);
                assert.match(node.source.value, /^\.\/lib\/[^/]+\.ts$/, path);
                assert.ok(implementations.has(`src/${node.source.value.slice(2)}`), path);
            }
        }
    });

    test(`${root}: imports stay within the package`, () => {
        for (const path of globSync(`${root}/{src,tests}/**/*.{ts,mjs}`)) {
            const file = parseSync(path, readFileSync(path, "utf8"));
            assert.deepEqual(file.errors, [], path);
            function check(id: string) {
                const message = `${path} imports ${id}`;
                if (id.startsWith(".") || id.startsWith("/")) {
                    const boundary = path.startsWith(`${root}/src/`) ? `${root}/src` : root;
                    assert.ok(resolve(dirname(path), id).startsWith(resolve(boundary) + sep), message);
                } else {
                    assert.ok(!id.startsWith("file:"), message);
                    for (const other of packages) {
                        if (other.root === root) continue;
                        const name = other.manifest.name;
                        assert.ok(id !== name && !id.startsWith(`${name}/`), message);
                    }
                }
            }
            new Visitor({
                ImportDeclaration: (node) => check(node.source.value),
                ExportAllDeclaration: (node) => check(node.source.value),
                ExportNamedDeclaration(node) {
                    if (node.source) check(node.source.value);
                },
                ImportExpression(node) {
                    assert.ok(node.source.type === "Literal" && typeof node.source.value === "string", path);
                    check(node.source.value);
                },
            }).visit(file.program);
        }
    });
}
