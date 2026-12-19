import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { validate } from "../src/lib/chains.ts";
import { applicablePattern } from "../src/lib/patterns.ts";
import { copyBackups, copySources, isDisabled, validRef, visibleAgents } from "../src/lib/setup.ts";
import { isFree } from "../src/lib/suggestions.ts";
import type { ModelEntry, Settings } from "../src/lib/types.ts";

const catalog: ModelEntry[] = [
    { providerID: "a", id: "one", variants: ["fast"] },
    { providerID: "a", id: "a-free", variants: [] },
    { providerID: "a", id: "also-free", variants: [] },
    { providerID: "b", id: "two", variants: [] },
    { providerID: "b", id: "b-free", variants: [] },
    { providerID: "c", id: "three", variants: ["slow"] },
    { providerID: "c", id: "c:free", variants: [] },
    { providerID: "d", id: "four", variants: [] },
];
const catalogRefs = catalog.map((model) => `${model.providerID}/${model.id}`);
const agentNames = ["build", "helper", "plan", "source", "target"];
const variantSuffixes = ["", "#fast", "#slow", "#default", "#unknown"];

const primary = gen.record({
    index: gen.int({ min: 0, max: catalog.length }),
    variant: gen.int({ min: 0, max: variantSuffixes.length - 1 }),
});
const picks = gen.array(gen.int({ min: 0, max: catalog.length - 1 }), { minLength: 1, maxLength: 3 });
const sourceRule = gen.record({
    owner: gen.int({ min: 0, max: agentNames.length - 2 }),
    picks,
});
const scopedRule = gen.record({
    key: gen.int({ min: 0, max: 2 }),
    picks,
});
const patternRule = gen.record({
    pattern: gen.constantFrom("a/*", "b/*", "*/*free", "*/*"),
    picks,
});
const scenario = gen.record({
    models: gen.uniqueArray(gen.int({ min: 0, max: catalog.length - 1 }), { minLength: 3, maxLength: 6 }),
    hidden: gen.uniqueArray(gen.int({ min: 0, max: agentNames.length - 2 }), { maxLength: 1 }),
    primaries: gen.array(primary, { minLength: agentNames.length, maxLength: agentNames.length }),
    sourceRules: gen.array(sourceRule, { minLength: 1, maxLength: 2 }),
    providerRules: gen.array(scopedRule, { maxLength: 1 }),
    patternRules: gen.array(patternRule, { maxLength: 1 }),
    disabledAgent: gen.int({ min: -1, max: agentNames.length - 1 }),
    target: gen.int({ min: 0, max: agentNames.length - 1 }),
    preferEligible: gen.int({ min: 0, max: 3 }),
});

function chainFrom(indexes: number[]) {
    const seen = new Set<string>();
    const chain: string[] = [];
    for (const index of indexes) {
        const ref = catalogRefs[index];
        const base = ref.split("#")[0];
        if (seen.has(base)) continue;
        seen.add(base);
        chain.push(ref);
    }
    return chain;
}

function settingsFrom(input: {
    models: number[];
    hidden: number[];
    primaries: { index: number; variant: number }[];
    sourceRules: { owner: number; picks: number[] }[];
    providerRules: { key: number; picks: number[] }[];
    patternRules: { pattern: string; picks: number[] }[];
    disabledAgent: number;
    target: number;
    preferEligible: number;
}): { settings: Settings; target: string } {
    const models = input.models.map((index) => catalog[index]);
    const agents = [...agentNames, "open", "title"];
    const agentModels: Record<string, string> = {};
    for (const [index, name] of agentNames.entries()) {
        const chosen = input.primaries[index];
        if (chosen.index === catalog.length) {
            agentModels[name] = "z/missing" + variantSuffixes[chosen.variant];
            continue;
        }
        const modelIndex = input.models.includes(chosen.index)
            ? chosen.index
            : input.models[chosen.index % input.models.length];
        agentModels[name] = catalogRefs[modelIndex] + variantSuffixes[chosen.variant];
    }
    const agentRules: Record<string, string[]> = {};
    for (const rule of input.sourceRules) {
        const chain = chainFrom(rule.picks);
        if (chain.length) agentRules[agentNames[rule.owner]] = chain;
    }
    const providerRules: Record<string, string[]> = {};
    for (const rule of input.providerRules) {
        const chain = chainFrom(rule.picks);
        if (chain.length) providerRules[["a", "b", "c"][rule.key]] = chain;
    }
    const patternRules: Record<string, string[]> = {};
    for (const rule of input.patternRules) {
        const chain = chainFrom(rule.picks);
        if (chain.length) patternRules[rule.pattern] = chain;
    }
    const ruleNames = Object.keys(agentRules);
    const disabled =
        input.disabledAgent >= 0 && ruleNames.length
            ? { agents: [ruleNames[input.disabledAgent % ruleNames.length]], providers: [] }
            : undefined;
    const config = validate({ agents: agentRules, providers: providerRules, patterns: patternRules, disabled });
    let target = agentNames[input.target];
    // Keep "open" unconfigured and, most of the time, give it a valid primary
    // outside every pattern and provider rule so eligible targets stay common.
    if (input.preferEligible < 3) {
        const candidate = models.find((model) => {
            const ref = `${model.providerID}/${model.id}`;
            return !applicablePattern(config, ref) && !Object.hasOwn(config.providers, model.providerID);
        });
        if (candidate) {
            agentModels.open = `${candidate.providerID}/${candidate.id}`;
            target = "open";
        }
    }
    const settings: Settings = {
        revision: "property",
        config,
        agents,
        hiddenAgents: input.hidden.map((index) => agentNames[index]),
        agentModels,
        models,
    };
    return { settings, target };
}

propTest(
    "copy eligibility keeps copySources equivalent to copyBackups and preserves the backup contract",
    property(scenario, (input, cx) => {
        const { settings, target } = settingsFrom(input);
        const { config, models } = settings;
        const copies = copySources(settings, target);
        const expected = new Map<string, string[]>();
        for (const [source, chain] of Object.entries(config.agents)) {
            if (isDisabled(config, "agents", source)) continue;
            const result = copyBackups(settings, chain, [target]);
            const copied = result.agents[target];
            assert.equal(copied === undefined, result.skipped.includes(target), "copy-backups-result-or-skipped");
            if (copied) expected.set(source, copied);
        }
        assert.deepEqual([...copies], [...expected], "copy-sources-matches-copy-backups");
        const primaryRef = settings.agentModels?.[target];
        const provider = primaryRef?.split("/")[0];
        const pattern = primaryRef ? applicablePattern(config, primaryRef) : undefined;
        const eligible =
            visibleAgents(settings).includes(target) &&
            !!primaryRef &&
            validRef(primaryRef, models) &&
            !Object.hasOwn(config.agents, target) &&
            !pattern &&
            !(provider !== undefined && Object.hasOwn(config.providers, provider));
        cx.collect(eligible ? "eligible-target" : "ineligible-target");
        if (!eligible) {
            assert.equal(copies.size, 0, "ineligible-target-has-no-copies");
            return;
        }
        const primary = primaryRef!;
        for (const [source, chain] of copies) {
            cx.collect("copied-source");
            assert.ok(!isDisabled(config, "agents", source), "copies-exclude-disabled-sources");
            assert.equal(chain[0], primary, "copied-chain-keeps-target-primary");
            assert.ok(chain.length > 1, "copied-chain-has-backups");
            const sourceBackups = config.agents[source].slice(1);
            const seen: Set<string> = new Set([primary.split("#")[0]]);
            let cursor = 0;
            for (const ref of chain.slice(1)) {
                const base = ref.split("#")[0];
                assert.ok(validRef(ref, models), "copied-backup-is-valid-ref");
                assert.ok(!seen.has(base), "copied-backup-unique-model");
                if (isFree(primary)) assert.ok(isFree(ref), "free-primary-keeps-free-backups");
                const at = sourceBackups.indexOf(ref, cursor);
                assert.ok(at >= cursor, "copied-backup-preserves-source-order");
                cursor = at + 1;
                seen.add(base);
            }
        }
    })
        .cover("eligible-target", 20)
        .cover("ineligible-target", 5)
        .cover("copied-source", 0),
);
