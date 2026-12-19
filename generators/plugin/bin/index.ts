#!/usr/bin/env node
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runTemplate } from "bingo";
import { features, schema, template } from "../src/template.ts";

async function main() {
    const flag = { type: "boolean" } as const;
    const { values } = parseArgs({
        options: {
            name: { type: "string" },
            mode: { type: "string" },
            "skip-requests": flag,
            help: flag,
            tui: flag,
            gui: flag,
            tools: flag,
            rpc: flag,
            tear: flag,
        },
    });
    const usage = "vp create plugin --no-interactive -- --name sample-clock [--tui] [--gui] [--tools] [--rpc] [--tear]";
    if (values.help) return console.log(usage);
    if (values.mode && values.mode !== "setup") throw new Error("This generator only creates new plugins.");
    if (!values.name && process.env.VP_CREATE_INTERACTIVE !== "0" && process.stdin.isTTY) {
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
            values.name = (await prompt.question("Plugin name (lowercase kebab-case): ")).trim();
            for (const key of Object.keys(features) as (keyof typeof features)[]) {
                if (!values[key])
                    values[key] = /^y(es)?$/i.test((await prompt.question(`${features[key]}? [y/N] `)).trim());
            }
        } finally {
            prompt.close();
        }
    }
    const parsed = schema.safeParse(values);
    if (!parsed.success) throw new Error(`Use a lowercase kebab-case name (1–64 characters).\n${usage}`);
    const options = parsed.data;
    const parent = fileURLToPath(new URL("../../../plugins", import.meta.url));
    if (realpathSync(parent) !== parent) throw new Error("Expected a regular plugins directory.");
    const directory = join(parent, options.name);
    // Reserve the name before Bingo writes anything, even for simultaneous runs.
    mkdirSync(directory);
    await runTemplate(template, { directory, mode: "setup", options, offline: true, skips: { requests: true } });
    console.log(`Created plugins/${options.name}. Verify with pnpm --filter opencode-${options.name} verify`);
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
});
