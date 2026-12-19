import { readFileSync } from "node:fs";
import { createTemplate } from "bingo";
import { z } from "zod";
import { sources } from "./sources.ts";

export const features = {
    tui: "Add a terminal palette command",
    gui: "Add a Rune GUI command",
    tools: "Register a read-only status tool",
    rpc: "Expose a status RPC",
    tear: "Include a Tear property test",
};

const enabled = z.boolean().default(false);
export const schema = z.object({
    name: z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
    tui: enabled,
    gui: enabled,
    tools: enabled,
    rpc: enabled,
    tear: enabled,
});
export type Options = z.infer<typeof schema>;

const json = (value: object) => JSON.stringify(value, null, 2) + "\n";

export function files(options: Options) {
    const { name, tui, gui, tools, rpc, tear } = options;
    const pkg = `opencode-${name}`;
    const ts = { $schema: "https://json.schemastore.org/tsconfig" };
    const entries = [
        `Server: \`${name}\``,
        ...(tui ? [`Terminal palette: \`${name}: Show status\``] : []),
        ...(gui ? [`Rune palette: \`${name}: Show status\``] : []),
        ...(tools ? [`Read-only tool: \`${name.replaceAll("-", "_")}_status\``] : []),
        ...(rpc ? [`RPC: \`${name}.status\``] : []),
        ...(tear ? ["Tear property tests run with the unit tests."] : []),
    ];
    const { src, tests } = sources(options);
    if (gui) {
        src["tsconfig.json"] = json({
            ...ts,
            extends: ["../../../tsconfig.base.json", "@opencode/plugin/gui-experimental/tsconfig.json"],
            include: ["gui.ts", "lib/gui.ts"],
        });
    }
    return {
        LICENSE: readFileSync(new URL("../../../LICENSE", import.meta.url), "utf8"),
        "README.md": `# ${name}\n\n- ${entries.join("\n- ")}\n\nRun \`pnpm --filter ${pkg} verify\` from the workspace root.\n`,
        "CHANGELOG.md": `# ${name} changelog\n\n## Unreleased\n\n## 0.1.0\n\n- Add the ${name} server plugin.\n`,
        "package.json": json({
            $schema: "https://json.schemastore.org/package.json",
            name: pkg,
            version: "0.1.0",
            private: true,
            license: "MIT",
            type: "module",
            files: [
                "src/*.ts",
                "src/lib/*.ts",
                ...(gui ? ["src/plugin.toml"] : []),
                "CHANGELOG.md",
                "LICENSE",
                "README.md",
            ],
            exports: {
                ".": "./src/server.ts",
                ...(tui && { "./tui": "./src/tui.ts" }),
                ...(gui && { "./gui-experimental": "./src/plugin.toml" }),
                ...(rpc && { "./rpc": "./src/rpc.ts" }),
            },
            scripts: {
                test: `cd ../.. && vp test plugins/${name}`,
                verify: `bash ../../scripts/verify.sh ${name}`,
                package: `bash ../../scripts/package.sh ${name}`,
            },
        }),
        "tsconfig.json": json({
            ...ts,
            extends: "../../tsconfig.base.json",
            include: ["src/**/*.ts", "tests/**/*.ts"],
            ...(gui && { exclude: ["src/gui.ts", "src/lib/gui.ts"] }),
        }),
        src,
        tests,
    };
}

export const template = createTemplate({
    options: schema.shape,
    produce: ({ options }) => ({ files: files(schema.parse(options)) }),
});
