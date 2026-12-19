import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { test } from "vite-plus/test";

for (const plugin of readdirSync("plugins")) {
    const root = `plugins/${plugin}`;
    if (!existsSync(`${root}/package.json`)) continue;

    test(`${plugin}: public TypeScript entries only re-export implementations from src/lib`, () => {
        const src = `${root}/src`;
        const entries = readdirSync(src).filter((file) => file.endsWith(".ts"));
        assert.ok(entries.length > 0, `Missing public entries in ${src}`);
        for (const entry of entries) {
            const path = `${src}/${entry}`;
            const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
            assert.ok(file.statements.length > 0, `Empty entry: ${path}`);
            for (const statement of file.statements) {
                assert.ok(
                    ts.isExportDeclaration(statement) && statement.moduleSpecifier,
                    `Expected a re-export in ${path}`,
                );
                const target = statement.moduleSpecifier.text;
                assert.match(target, /^\.\/lib\/[^/]+\.ts$/, path);
                assert.ok(existsSync(`${src}/${target}`), `Missing ${target} referenced by ${path}`);
            }
        }
    });
}
