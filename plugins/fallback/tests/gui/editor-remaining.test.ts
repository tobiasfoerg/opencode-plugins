import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { validate } from "../../src/lib/chains.ts";
import { configure, type Dialog } from "../../src/lib/editor.ts";
import type { ModelEntry, Settings } from "../../src/lib/types.ts";

function trackedModel(providerID: string, id: string, variants: string[], onRead: () => void): ModelEntry {
    return {
        get providerID() {
            onRead();
            return providerID;
        },
        get id() {
            onRead();
            return id;
        },
        variants,
    };
}

test("editor chain redraws reuse remaining models and compute pattern match counts once", async () => {
    let reads = 0;
    const models = [
        trackedModel("a", "one", ["fast"], () => reads++),
        trackedModel("a", "two", [], () => reads++),
        trackedModel("b", "free-free", [], () => reads++),
    ];
    const settings: Settings = {
        revision: "r1",
        config: validate({ patterns: { "a/*": ["a/one"] } }),
        agents: [],
        models,
    };
    let mainCalls = 0;
    let settled = -1;
    let sawReadded = false;
    const dialog: Dialog = {
        async select({ title, options }) {
            const values = options.map((option) => option.value);
            const pick = (value: string) => options.find((option) => option.value === value)?.value;
            if (title.startsWith("Backups for")) {
                mainCalls++;
                assert.match(title, /Backups for a\/\* · 2 source matches/);
                if (settled < 0) settled = reads;
                else assert.equal(reads, settled);
                if (mainCalls === 1) return pick("add");
                if (mainCalls === 2) return pick("0");
                if (mainCalls === 3) return pick("1");
                if (mainCalls === 4) return pick("add");
                if (mainCalls === 5) return pick("done");
            }
            if (title === "Add backup") {
                assert.deepEqual(values, ["a/two", "b/free-free"]);
                if (mainCalls === 4) sawReadded = true;
                return pick("a/two");
            }
            if (title === "Variant for a/one") return pick("fast");
            if (title === "a/one") return pick("variant");
            if (title === "a/two") return pick("remove");
            throw new Error(`Unexpected dialog ${title}: ${values.join(", ")}`);
        },
        async prompt() {
            throw new Error("Unexpected prompt");
        },
        async confirm() {
            return true;
        },
    };
    const result = await configure(dialog, settings, "edit", undefined, "a/*");
    assert.ok(result);
    assert.equal(mainCalls, 5);
    assert.equal(sawReadded, true);
    assert.deepEqual(result.input.config.patterns, { "a/*": ["a/one#fast", "a/two"] });
});
