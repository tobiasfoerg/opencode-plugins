import type { Options } from "./template.ts";

export function sources({ name, tui, gui, tools, rpc, tear }: Options) {
    const tool = `${name.replaceAll("-", "_")}_status`;
    const entry = (part: string) => `export { default } from "./lib/${part}.ts";\n`;
    const lib: Record<string, string> = {};
    const src: Record<string, string | typeof lib> & { lib: typeof lib } = { "server.ts": entry("server"), lib };
    const tests: Record<string, string> = {};
    const registrations = [];
    if (rpc) {
        src["rpc.ts"] = entry("rpc");
        lib["rpc.ts"] = `import { Rpc } from "@opencode/plugin/rpc";

export default Rpc.define({
    id: "${name}",
    methods: {
        status: {
            input: { type: "object", properties: {}, additionalProperties: false },
            output: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
        },
    },
    events: {},
});
`;
        registrations.push(`await ctx.rpc.register(rpc, { status: async () => ({ id: "${name}" }) });`);
    }
    if (tools) {
        registrations.push(`await ctx.tool.transform((editor) => {
            editor.add({
                name: "${tool}",
                description: "Report whether the ${name} plugin is active.",
                options: { codemode: false },
                input: { type: "object", properties: {}, additionalProperties: false },
                execute: async () => ({ content: "${name} is active." }),
            });
        });`);
    }
    lib["server.ts"] = `import { Plugin } from "@opencode/plugin";
${rpc ? 'import rpc from "./rpc.ts";\n' : ""}
export default Plugin.define({
    id: "${name}",
    ${registrations.length ? "async setup(ctx)" : "setup()"} {
        ${registrations.join("\n        ") || "// Register plugin behavior here."}
    },
});
`;
    if (tui) {
        src["tui.ts"] = entry("tui");
        lib["tui.ts"] = `import { Plugin } from "@opencode/plugin/tui";

export default Plugin.define({
    id: "${name}.tui",
    setup(ctx) {
        ctx.keymap.layer(() => ({
            mode: "global",
            commands: [{
                id: "${name}.status",
                title: "${name}: Show status",
                palette: true,
                run: () => ctx.ui.toast.show({ title: "${name}", message: "Terminal plugin is active.", variant: "info" }),
            }],
        }));
    },
});
`;
    }
    if (gui) {
        src["gui.ts"] = entry("gui");
        src["plugin.toml"] = `#:schema ../../../node_modules/@opencode/plugin/gui-experimental/plugin.schema.json
id = "${name}"
name = "${name}"
version = "0.1.0"
contract = "1.22"
entry = "gui.ts"
capabilities = []
`;
        lib["gui.ts"] = `import plugin from "@opencode/plugin";

export default plugin.defineWindow((ctx) => {
    const toast = ctx.GetService("Toast");
    ctx.AddCommand({
        id: "status",
        title: "${name}: Show status",
        run: () => toast.Info("${name} window plugin is active."),
    });
});
`;
    }
    tests["server.test.ts"] = `import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import plugin from "../src/server.ts";

test("server registers the package ID", () => {
    assert.equal(plugin.id, "${name}");
});
`;
    if (tear) {
        tests["setup.test.ts"] = `import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import plugin from "../src/server.ts";

propTest("setup leaves user options unchanged and registers stable names", property(gen.string(), async (value) => {
    const options = Object.freeze({ label: value });
    const names: string[] = [];
    const ctx = {
        options,
        rpc: { register(contract: { id: string }) { names.push(contract.id); } },
        tool: {
            transform(apply: (editor: { add(tool: { name: string }): void }) => void) {
                apply({ add(tool) { names.push(tool.name); } });
            },
        },
    };
    await plugin.setup(ctx as unknown as Parameters<typeof plugin.setup>[0]);
    assert.deepEqual(options, { label: value });
    assert.deepEqual(names, ${JSON.stringify([...(rpc ? [name] : []), ...(tools ? [tool] : [])])});
}));
`;
    }
    return { src, tests };
}
