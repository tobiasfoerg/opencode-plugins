import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import type { ToolEditor } from "@opencode/plugin/promise/tool";
import { registerTools } from "../src/lib/tools.ts";
import { validate } from "../src/lib/chains.ts";
import type { Settings, Status } from "../src/lib/types.ts";

propTest(
    "concatenated filtered catalog pages reconstruct the inventory without loss or duplication",
    property(gen.array(gen.int({ min: 0, max: 100 }), { minLength: 0, maxLength: 12 }), async (ids) => {
        const models = ids.map((id, index) => ({ providerID: "p", id: `m${id}-${index}`, variants: [] }));
        const inventory: Settings = {
            revision: "r",
            config: validate({}),
            agents: [],
            models: models.flatMap((model) => [model, { ...model, providerID: "other" }]),
        };
        const tools: Record<
            string,
            {
                execute(
                    input: Record<string, unknown>,
                    context: { sessionID: string; signal: AbortSignal },
                ): Promise<{ content: string }>;
            }
        > = {};
        const editor: ToolEditor = {
            list: () => [],
            get: () => undefined,
            namespace() {},
            add(tool) {
                tools[tool.name] = tool as unknown as (typeof tools)[string];
            },
            update() {},
            remove() {},
        };
        registerTools(editor, {
            async approve() {
                return false;
            },
            async settings() {
                return inventory;
            },
            async status(): Promise<Status> {
                throw new Error("Not implemented");
            },
        });
        const actual: Settings["models"] = [];
        const limit = 3;
        for (let offset = 0; ;) {
            const response = JSON.parse(
                (
                    await tools.fallback_settings.execute(
                        {
                            catalog: { kind: "models", query: "p/", offset, limit },
                            includeSuggestions: false,
                        },
                        { sessionID: "property", signal: new AbortController().signal },
                    )
                ).content,
            );
            actual.push(...response.models);
            if (!response.catalog.hasMore) break;
            assert(response.catalog.nextOffset > offset && response.catalog.nextOffset <= models.length);
            offset = response.catalog.nextOffset;
        }
        assert.deepEqual(actual, models, "pages-preserve-filtered-inventory");
        assert.equal(
            new Set(actual.map((model) => `${model.providerID}/${model.id}`)).size,
            models.length,
            "pages-have-no-duplicates",
        );
    }).example([[1, 2, 3, 4]]),
);
