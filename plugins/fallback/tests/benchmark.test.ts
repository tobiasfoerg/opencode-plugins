import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { isFree, suggestions, validRef } from "../src/lib/suggestions.ts";
import { makeSettings, profiles } from "./benchmark-fixture.ts";

const scales = gen.frequency([
    [1, gen.constant(profiles[0])],
    [1, gen.constant(profiles[1])],
    [1, gen.constant(profiles[2])],
    [
        9,
        gen.record({
            providers: gen.int({ min: 2, max: 6 }),
            modelsPerProvider: gen.int({ min: 1, max: 4 }),
            agents: gen.int({ min: 1, max: 12 }),
            ruleChains: gen.int({ min: 0, max: 5 }),
            providerRules: gen.int({ min: 0, max: 3 }),
            chainLength: gen.int({ min: 1, max: 4 }),
        }),
    ],
]);

propTest(
    "benchmark synthetic catalog scales exercise intended eligible suggestions",
    property(scales, (scale, cx) => {
        const settings = makeSettings(scale);
        const result = suggestions(settings);
        cx.collect(scale.agents <= 4 ? "agents:1-4" : scale.agents <= 8 ? "agents:5-8" : "agents:9+");
        cx.collect(
            settings.models.length <= 8 ? "catalog:<=8" : settings.models.length <= 16 ? "catalog:9-16" : "catalog:17+",
        );
        assert.equal(result.length, settings.agents.length, "benchmark-all-agents-suggested");
        for (const [index, name] of settings.agents.entries()) {
            const item = result[index];
            const primary = settings.agentModels?.[name];
            assert.equal(item.name, name, "benchmark-preserves-agent-order");
            assert(primary, "benchmark-agent-has-primary");
            assert.equal(item.primary, primary, "benchmark-keeps-exact-primary");
            assert.equal(item.backups.length, 1, "benchmark-agent-gets-one-backup");
            const [backup] = item.backups;
            assert.notEqual(backup.split("#", 1)[0], primary.split("#", 1)[0], "benchmark-backup-differs-from-primary");
            assert.equal(validRef(backup, settings.models), true, "benchmark-backup-is-valid-ref");
            assert.notEqual(
                backup.split("/", 1)[0],
                primary.split("/", 1)[0],
                "benchmark-prefers-cross-provider-backup",
            );
            if (isFree(primary)) {
                assert.equal(isFree(backup), true, "benchmark-free-primary-keeps-free-backup");
            }
            assert.match(item.reason, /· different provider$/u, "benchmark-reason-reports-provider-rank");
        }
    }),
);
