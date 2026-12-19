import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [, , slug, ...extra] = process.argv;
if (!slug || extra.length || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 64) {
    throw new Error("Usage: vp run create-plugin <lowercase-kebab-case-name>");
}
const root = join("plugins", slug);
// The initial mkdir fails atomically if the package already exists.
mkdirSync(root);
mkdirSync(join(root, "src/lib"), { recursive: true });
mkdirSync(join(root, "tests"));
function write(file: string, value: string | object) {
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    writeFileSync(join(root, file), `${text}\n`, { flag: "wx" });
}

copyFileSync("LICENSE", join(root, "LICENSE"));
write("package.json", {
    $schema: "https://json.schemastore.org/package.json",
    name: `opencode-${slug}`,
    version: "0.1.0",
    private: true,
    license: "MIT",
    type: "module",
    files: ["src/*.ts", "src/lib/*.ts", "CHANGELOG.md", "LICENSE", "README.md"],
    exports: { ".": "./src/server.ts" },
    scripts: {
        test: `cd ../.. && vp test plugins/${slug}`,
        verify: `bash ../../scripts/verify.sh ${slug}`,
        package: `bash ../../scripts/package.sh ${slug}`,
    },
});
write("tsconfig.json", {
    $schema: "https://json.schemastore.org/tsconfig",
    extends: "../../tsconfig.base.json",
    include: ["src/**/*.ts", "tests/**/*.ts"],
});
write("README.md", `# ${slug}\n\nRun \`pnpm --filter opencode-${slug} verify\` from the workspace root.`);
write("CHANGELOG.md", `# ${slug} changelog\n\n## Unreleased\n\n## 0.1.0\n\n- Add the ${slug} server plugin.`);
write("src/server.ts", 'export { default } from "./lib/server.ts";');
write(
    "src/lib/server.ts",
    `import { Plugin } from "@opencode/plugin";

export default Plugin.define({
    id: "${slug}",
    setup() {
        // Register plugin behavior here.
    },
});`,
);
write(
    "tests/server.test.ts",
    `import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import plugin from "../src/server.ts";

test("server registers the package ID", () => {
    assert.equal(plugin.id, "${slug}");
});`,
);
execFileSync("vp", ["fmt", root], { stdio: "inherit" });
console.log(`Created ${root}. Run vp install, then pnpm --filter opencode-${slug} verify.`);
