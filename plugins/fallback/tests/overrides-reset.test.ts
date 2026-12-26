import assert from "node:assert/strict";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { validate } from "../src/lib/chains.ts";
import { loadConfig, saveConfig, type ResolvedConfig } from "../src/lib/overrides.ts";
import type { Scope } from "../src/lib/types.ts";

const chains = [["a/one"], ["b/two"], ["a/one", "b/two"], ["c/three", "a/one"], ["b/two", "c/three"]] as const;
const chainGen = gen.constantFrom(...chains);

const rawConfigGen = gen
    .record({
        a1: gen.constantFrom("none", "one", "two"),
        a2: gen.constantFrom("none", "one", "two"),
        p1: gen.constantFrom("none", "one", "two"),
        a1Chain: chainGen,
        a2Chain: chainGen,
        p1Chain: chainGen,
        pattern: gen.constantFrom("none", "a/*", "*/*"),
        patternChain: chainGen,
        cooldown: gen.constantFrom("omit", 1, 90, 600),
        a1Disabled: gen.bool(),
        a2Disabled: gen.bool(),
        p1Disabled: gen.bool(),
        patternDisabled: gen.bool(),
    })
    .map((value) => {
        const config: Record<string, unknown> = { agents: {}, providers: {} };
        const agents = config.agents as Record<string, string[]>;
        const providers = config.providers as Record<string, string[]>;
        const disabled = { agents: [] as string[], providers: [] as string[], patterns: [] as string[] };
        const nextChain = (base: readonly string[]) => {
            const index = chains.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(base));
            return [...chains[(index + 1) % chains.length]];
        };
        const pick = (mode: string, one: readonly string[]) =>
            mode === "none" ? undefined : mode === "one" ? [...one] : nextChain(one);
        const a1 = pick(value.a1, value.a1Chain);
        const a2 = pick(value.a2, value.a2Chain);
        const p1 = pick(value.p1, value.p1Chain);
        if (a1) {
            agents.a1 = a1;
            if (value.a1Disabled) disabled.agents.push("a1");
        }
        if (a2) {
            agents.a2 = a2;
            if (value.a2Disabled) disabled.agents.push("a2");
        }
        if (p1) {
            providers.p1 = p1;
            if (value.p1Disabled) disabled.providers.push("p1");
        }
        if (value.pattern !== "none") {
            config.patterns = { [value.pattern]: [...value.patternChain] };
            if (value.patternDisabled) disabled.patterns.push(value.pattern);
        }
        if (disabled.agents.length || disabled.providers.length || disabled.patterns.length) {
            config.disabled = {
                agents: disabled.agents,
                providers: disabled.providers,
                ...(disabled.patterns.length ? { patterns: disabled.patterns } : {}),
            };
        }
        if (value.cooldown !== "omit") config.cooldownSeconds = value.cooldown;
        return config;
    });

const resetKeys = [
    "cooldownSeconds",
    "agents:a1",
    "agents:a2",
    "providers:p1",
    "patterns:a/*",
    "patterns:*/*",
] as const;
const resetGen = gen
    .array(gen.constantFrom(...resetKeys), { minLength: 1, maxLength: 5 })
    .map((keys) => [...new Set(keys)]);

const universe: { scope: Scope | "cooldownSeconds"; name?: string; key: string }[] = [
    { scope: "cooldownSeconds", key: "cooldownSeconds" },
    { scope: "agents", name: "a1", key: "agents:a1" },
    { scope: "agents", name: "a2", key: "agents:a2" },
    { scope: "providers", name: "p1", key: "providers:p1" },
    { scope: "patterns", name: "a/*", key: "patterns:a/*" },
    { scope: "patterns", name: "*/*", key: "patterns:*/*" },
];

function rules(resolved: ResolvedConfig, scope: Scope) {
    return (scope === "patterns" ? resolved.config.patterns : resolved.config[scope]) ?? {};
}
function normalized(config: ResolvedConfig["config"]) {
    const copy = structuredClone(config);
    if (copy.disabled) {
        copy.disabled.agents = [...copy.disabled.agents].sort();
        copy.disabled.providers = [...copy.disabled.providers].sort();
        if (copy.disabled.patterns) copy.disabled.patterns = [...copy.disabled.patterns].sort();
    }
    return copy;
}
function disabled(resolved: ResolvedConfig, scope: Scope, name: string) {
    return resolved.config.disabled?.[scope]?.includes(name) ?? false;
}

propTest(
    "reset overrides restores only selected keys and reset-all restores options",
    property(
        rawConfigGen,
        rawConfigGen,
        rawConfigGen,
        gen.constantFrom("none", "legacy"),
        resetGen,
        (options, savedLegacy, editedRaw, initialKind, keys) => {
            const base = loadConfig(options, undefined).resolved;
            const edited = validate(editedRaw);
            const initial = loadConfig(options, initialKind === "legacy" ? validate(savedLegacy) : undefined);
            const saved = saveConfig(initial, edited);
            const current = loadConfig(options, JSON.parse(JSON.stringify(saved.stored)));
            assert.deepEqual(
                normalized(current.resolved.config),
                normalized(edited),
                "save-reproduces-effective-config",
            );
            assert.equal(current.resolved.legacy, initialKind === "legacy", "save-preserves-legacy-mask");
            const before = current.resolved;
            const reset = saveConfig(current, before.config, keys);
            const after = loadConfig(options, JSON.parse(JSON.stringify(reset.stored))).resolved;
            assert.deepEqual(after.config, reset.resolved.config, "reset-persists-effective-config");
            assert.deepEqual(after.sources, reset.resolved.sources, "reset-persists-sources");
            assert.equal(after.legacy, reset.resolved.legacy, "reset-persists-legacy");
            assert.equal(reset.resolved.legacy, initialKind === "legacy", "partial-reset-preserves-legacy-mask");

            for (const entry of universe) {
                const selected = keys.includes(entry.key as (typeof resetKeys)[number]);
                const key = `${entry.key}-${selected ? "reset" : "kept"}`;
                if (entry.scope === "cooldownSeconds") {
                    assert.equal(
                        reset.resolved.config.cooldownSeconds,
                        selected ? base.config.cooldownSeconds : before.config.cooldownSeconds,
                        `cooldown-${key}`,
                    );
                    assert.equal(
                        reset.resolved.sources.cooldownSeconds,
                        selected ? base.sources.cooldownSeconds : before.sources.cooldownSeconds,
                        `cooldown-source-${key}`,
                    );
                    continue;
                }
                const expected = selected
                    ? rules(base, entry.scope)[entry.name!]
                    : rules(before, entry.scope)[entry.name!];
                assert.deepEqual(rules(reset.resolved, entry.scope)[entry.name!], expected, `rule-${key}`);
                assert.equal(
                    disabled(reset.resolved, entry.scope, entry.name!),
                    selected ? disabled(base, entry.scope, entry.name!) : disabled(before, entry.scope, entry.name!),
                    `disabled-${key}`,
                );
                assert.equal(
                    reset.resolved.sources[entry.key],
                    selected ? base.sources[entry.key] : before.sources[entry.key],
                    `source-${key}`,
                );
            }

            const all = saveConfig(current, before.config, true);
            assert.deepEqual(normalized(all.resolved.config), normalized(base.config), "reset-all-config");
            assert.deepEqual(all.resolved.sources, base.sources, "reset-all-sources");
            assert.equal(all.resolved.legacy, false, "reset-all-clears-legacy");

            const snapshot = JSON.stringify(current.stored);
            for (const invalid of [[""], ["bogus"], ["bogus:x"], ["agents:"], ["patterns:missing"]]) {
                assert.throws(() => saveConfig(current, before.config, invalid), /Invalid|Use|pattern|source/i);
                assert.equal(JSON.stringify(current.stored), snapshot, "invalid-reset-does-not-mutate-stored");
            }
        },
    ),
);
