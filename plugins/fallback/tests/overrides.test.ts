import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { validate } from "../src/lib/chains.ts";
import { configStore } from "../src/lib/config.ts";

type Storage = Parameters<typeof configStore>[0]["storage"];

function memory(initial?: unknown) {
    const data = new Map<string, unknown>();
    if (initial !== undefined) data.set("config", structuredClone(initial));
    const storage: Storage = {
        async get(key) {
            return structuredClone(data.get(key));
        },
        async set(key, value) {
            data.set(key, structuredClone(value));
        },
        async remove(key) {
            data.delete(key);
        },
        async scan() {
            throw new Error("Unexpected scan");
        },
    } as Storage;
    return { data, storage };
}

const chainA = ["a/one", "a/two"];
const chainB = ["b/one", "b/two"];

test("options baseline strips reports, exposes inherited and default sources, and stays untouched", async () => {
    const { data, storage } = memory();
    const options = {
        reports: { enabled: "not a routing setting" },
        agents: { build: chainA },
        cooldownSeconds: 90,
    };
    const store = configStore({ storage, options });
    const read = await store.readConfig();
    assert.deepEqual(read.config, validate({ agents: { build: chainA }, cooldownSeconds: 90 }));
    assert.deepEqual(read.sources, { cooldownSeconds: "options", "agents:build": "options" });
    assert.equal(read.legacy, false);
    assert.equal(data.size, 0);

    const defaults = await configStore({ storage, options: { reports: { days: 7 } } }).readConfig();
    assert.deepEqual(defaults.config, validate({}));
    assert.deepEqual(defaults.sources, { cooldownSeconds: "default" });
});

test("legacy saved snapshots stay exact, including absent rules shadowing options", async () => {
    const saved = validate({ agents: { build: chainB }, cooldownSeconds: 600 });
    const { storage } = memory(saved);
    const options = {
        agents: { build: chainA, extra: chainA },
        providers: { p: ["a/one"] },
        patterns: { "a/*": ["a/two"] },
        cooldownSeconds: 12,
    };
    const read = await configStore({ storage, options }).readConfig();
    assert.deepEqual(read.config, saved);
    assert.equal(read.legacy, true);
    assert.equal(read.sources?.["agents:build"], "ui");
    assert.equal(read.sources?.["agents:extra"], "ui");
    assert.equal(read.sources?.["providers:p"], "ui");
    assert.equal(read.sources?.["patterns:a/*"], "ui");
    assert.equal(read.sources?.cooldownSeconds, "ui");
});

test("legacy saves keep the mask, reset keys lift one key, and reset-all lifts the mask", async () => {
    const saved = validate({
        agents: { build: chainB },
        disabled: { agents: ["build"], providers: [] },
        cooldownSeconds: 300,
    });
    const options = {
        agents: { build: chainA, extra: chainA },
        providers: { p: ["a/one"] },
        cooldownSeconds: 90,
    };
    const { data, storage } = memory(saved);
    const store = configStore({ storage, options });
    const initial = await store.readConfig();

    const edited = await store.saveConfig({
        ...initial,
        config: validate({
            agents: { build: chainB },
            disabled: { agents: ["build"], providers: [] },
            cooldownSeconds: 301,
        }),
    });
    assert.deepEqual(edited.config, {
        agents: { build: chainB },
        providers: {},
        cooldownSeconds: 301,
        disabled: { agents: ["build"], providers: [] },
    });
    assert.equal(edited.legacy, true);
    assert.equal(edited.sources?.["agents:extra"], "ui");
    assert.equal(edited.sources?.["providers:p"], "ui");

    const one = await store.saveConfig({ ...edited, config: edited.config, resetOverrides: ["agents:build"] });
    assert.deepEqual(one.config.agents.build, chainA);
    assert.equal(one.config.disabled, undefined);
    assert.equal(one.config.agents.extra, undefined);
    assert.equal(one.config.providers.p, undefined);
    assert.equal(one.config.cooldownSeconds, 301);
    assert.equal(one.sources?.["agents:build"], "options");
    assert.equal(one.sources?.["agents:extra"], "ui");
    assert.equal(one.sources?.["cooldownSeconds"], "ui");
    assert.equal(one.legacy, true);

    const all = await store.saveConfig({ ...one, config: one.config, resetOverrides: true });
    assert.deepEqual(all.config, validate(options));
    assert.equal(all.legacy, false);
    assert.deepEqual(all.sources, {
        cooldownSeconds: "options",
        "agents:build": "options",
        "agents:extra": "options",
        "providers:p": "options",
    });
    assert.ok(data.has("config"));
});

test("new saves persist only sparse overrides and do not copy unrelated options", async () => {
    const options = {
        agents: { build: chainA },
        providers: { p: ["a/one"] },
        patterns: { "a/*": ["a/two"] },
        cooldownSeconds: 90,
    };
    const { data, storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const saved = await store.saveConfig({
        ...initial,
        config: validate({ ...options, cooldownSeconds: 120 }),
    });
    assert.equal(saved.config.cooldownSeconds, 120);
    assert.deepEqual(saved.config.agents, options.agents);
    assert.deepEqual(saved.config.providers, options.providers);
    assert.deepEqual(saved.config.patterns, options.patterns);
    assert.equal(saved.sources?.cooldownSeconds, "ui");
    assert.equal(saved.sources?.["agents:build"], "options");
    assert.equal(saved.legacy, false);

    const raw = JSON.stringify(data.get("config"));
    assert.match(raw, /"cooldownSeconds":120/);
    assert.doesNotMatch(raw, /a\/one|a\/two|build|providers|patterns/);

    const unchanged = await store.saveConfig({ ...saved, resetOverrides: ["cooldownSeconds"] });
    assert.equal(unchanged.config.cooldownSeconds, 90);
    assert.equal(unchanged.sources?.cooldownSeconds, "options");
    const stored = data.get("config") as Record<string, unknown>;
    assert.equal(stored.cooldownSeconds, undefined);
    assert.equal(stored.agents, undefined);
    assert.equal(stored.providers, undefined);
    assert.equal(stored.patterns, undefined);
});

test("deleting an inherited or overridden rule stores a tombstone that reset can lift", async () => {
    const options = { agents: { build: chainA }, cooldownSeconds: 90 };
    const { data, storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const removed = await store.saveConfig({
        ...initial,
        config: validate({ cooldownSeconds: 90 }),
    });
    assert.deepEqual(removed.config.agents, {});
    assert.equal(removed.sources?.["agents:build"], "ui");
    assert.match(JSON.stringify(data.get("config")), /"chain":null/);

    const otherLocation = await configStore({
        storage,
        options: { agents: { build: chainB, other: chainB } },
    }).readConfig();
    assert.deepEqual(otherLocation.config.agents, { other: chainB });
    assert.equal(otherLocation.sources?.["agents:build"], "ui");
    assert.equal(otherLocation.sources?.["agents:other"], "options");

    const restored = await store.saveConfig({
        ...removed,
        config: removed.config,
        resetOverrides: ["agents:build"],
    });
    assert.deepEqual(restored.config.agents, { build: chainA });
    assert.equal(restored.sources?.["agents:build"], "options");

    const created = await store.saveConfig({
        ...restored,
        config: validate({
            agents: { build: chainA, extra: chainB },
            cooldownSeconds: 90,
        }),
    });
    assert.deepEqual(created.config.agents.extra, chainB);
    const deleted = await store.saveConfig({
        ...created,
        config: validate({ agents: { build: chainA }, cooldownSeconds: 90 }),
    });
    assert.equal(deleted.config.agents.extra, undefined);
    assert.equal(deleted.sources?.["agents:extra"], "ui");
    const reset = await store.saveConfig({
        ...deleted,
        config: deleted.config,
        resetOverrides: ["agents:extra"],
    });
    assert.equal(reset.config.agents.extra, undefined);
    assert.equal(reset.sources?.["agents:extra"], undefined);
});

test("toggling disabled alone persists only the disabled preference, never inherited chains", async () => {
    const options = { agents: { build: chainA }, providers: {}, cooldownSeconds: 90 };
    const { data, storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const disabledConfig = validate({
        agents: { build: chainA },
        providers: {},
        cooldownSeconds: 90,
        disabled: { agents: ["build"], providers: [] },
    });
    const saved = await store.saveConfig({ ...initial, config: disabledConfig });
    assert.equal(saved.config.disabled?.agents?.[0], "build");
    assert.equal(saved.sources?.["agents:build"], "ui");
    const raw = JSON.stringify(data.get("config"));
    assert.doesNotMatch(raw, /a\/one|a\/two/);

    const other = await configStore({ storage, options: { agents: { build: chainB } } }).readConfig();
    assert.deepEqual(other.config.agents.build, chainB);
    assert.deepEqual(other.config.disabled?.agents, ["build"]);

    const enabled = await store.saveConfig({
        ...saved,
        config: validate({
            agents: { build: chainA },
            providers: {},
            cooldownSeconds: 90,
            disabled: { agents: [], providers: [] },
        }),
    });
    assert.equal(enabled.config.disabled, undefined);
    const stored = data.get("config") as Record<string, unknown>;
    assert.deepEqual(stored.agents, { build: { disabled: false } });
});

test("disabling an option-disabled rule stores false without copying its chain", async () => {
    const options = {
        agents: { build: chainA },
        cooldownSeconds: 90,
        disabled: { agents: ["build"], providers: [] },
    };
    const { data, storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    assert.deepEqual(initial.config.disabled?.agents, ["build"]);
    const enabled = await store.saveConfig({
        ...initial,
        config: validate({ agents: { build: chainA }, cooldownSeconds: 90 }),
    });
    assert.equal(enabled.config.disabled, undefined);
    assert.equal(enabled.sources?.["agents:build"], "ui");
    const raw = JSON.stringify(data.get("config"));
    assert.doesNotMatch(raw, /a\/one|a\/two/);
    const reset = await store.saveConfig({ ...enabled, config: enabled.config, resetOverrides: ["agents:build"] });
    assert.deepEqual(reset.config.disabled?.agents, ["build"]);
});

test("editing chains in one location leaves other locations' option rules and patterns intact", async () => {
    const { storage } = memory();
    const optionsA = { agents: { build: chainA }, providers: { p: ["a/one"] }, patterns: { "a/*": ["a/two"] } };
    const optionsB = {
        agents: { build: chainB, extra: chainB },
        providers: { b: ["b/one"] },
        patterns: { "b/*": ["b/two"] },
    };
    const storeA = configStore({ storage, options: optionsA });
    const initial = await storeA.readConfig();
    const edited = await storeA.saveConfig({
        ...initial,
        config: validate({
            ...optionsA,
            agents: { build: chainB },
            cooldownSeconds: 45,
        }),
    });
    assert.equal(edited.config.cooldownSeconds, 45);
    const readB = await configStore({ storage, options: optionsB }).readConfig();
    assert.deepEqual(readB.config.agents, { build: chainB, extra: chainB });
    assert.deepEqual(readB.config.providers, { b: ["b/one"] });
    assert.deepEqual(readB.config.patterns, { "b/*": ["b/two"] });
    assert.equal(readB.config.cooldownSeconds, 45);
    assert.equal(readB.sources?.["agents:build"], "ui");
    assert.equal(readB.sources?.["agents:extra"], "options");
    assert.equal(readB.sources?.["providers:b"], "options");
    assert.equal(readB.sources?.["patterns:b/*"], "options");
});

test("rule override entirely replaces the baseline rule's disabled state and reset removes it", async () => {
    const options = {
        agents: { build: chainA },
        cooldownSeconds: 90,
        disabled: { agents: ["build"], providers: [] },
    };
    const { storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const saved = await store.saveConfig({
        ...initial,
        config: validate({ agents: { build: chainB }, cooldownSeconds: 90 }),
    });
    assert.deepEqual(saved.config.agents.build, chainB);
    assert.equal(saved.config.disabled, undefined);
    assert.equal(saved.sources?.["agents:build"], "ui");
    const reset = await store.saveConfig({
        ...saved,
        config: saved.config,
        resetOverrides: ["agents:build"],
    });
    assert.deepEqual(reset.config.agents.build, chainA);
    assert.deepEqual(reset.config.disabled?.agents, ["build"]);
    assert.equal(reset.sources?.["agents:build"], "options");
});

test("editing back to an option value preserves the explicit choice until reset", async () => {
    const options = { agents: { build: chainA }, cooldownSeconds: 90 };
    const { data, storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const changed = await store.saveConfig({
        ...initial,
        config: validate({ agents: { build: chainB }, cooldownSeconds: 120 }),
    });
    assert.equal(changed.sources?.["agents:build"], "ui");
    const reverted = await store.saveConfig({
        ...changed,
        config: validate({ agents: { build: chainA }, cooldownSeconds: 90 }),
    });
    assert.deepEqual(reverted.config, validate(options));
    assert.deepEqual(reverted.sources, { cooldownSeconds: "ui", "agents:build": "ui" });
    const stored = data.get("config") as Record<string, unknown>;
    assert.equal(stored.cooldownSeconds, 90);
    const changedOptions = configStore({ storage, options: { cooldownSeconds: 42, agents: { build: chainB } } });
    assert.deepEqual((await changedOptions.readConfig()).config, reverted.config);
    await assert.rejects(changedOptions.saveConfig({ ...reverted, resetOverrides: true }), /Reload/);
});

test("cooldown, pattern and provider resets leave unrelated overrides in place", async () => {
    const options = {
        agents: { build: chainA },
        providers: { p: ["a/one"] },
        patterns: { "a/*": ["a/two"] },
        cooldownSeconds: 90,
    };
    const { storage } = memory();
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const changed = await store.saveConfig({
        ...initial,
        config: validate({
            agents: { build: chainB },
            providers: { p: ["b/one"] },
            patterns: { "a/*": ["b/two"] },
            cooldownSeconds: 120,
        }),
    });
    const reset = await store.saveConfig({
        ...changed,
        config: changed.config,
        resetOverrides: ["cooldownSeconds", "providers:p", "patterns:a/*"],
    });
    assert.deepEqual(reset.config.agents.build, chainB);
    assert.deepEqual(reset.config.providers.p, ["a/one"]);
    assert.deepEqual(reset.config.patterns?.["a/*"], ["a/two"]);
    assert.equal(reset.config.cooldownSeconds, 90);
    assert.equal(reset.sources?.cooldownSeconds, "options");
    assert.equal(reset.sources?.["providers:p"], "options");
    assert.equal(reset.sources?.["patterns:a/*"], "options");
    assert.equal(reset.sources?.["agents:build"], "ui");
});

test("revisions include override state and legacy state, not just the effective config", async () => {
    const options = { cooldownSeconds: 90 };
    const one = memory();
    const two = memory();
    const plain = await configStore({ storage: one.storage, options }).readConfig();
    const saved = await configStore({ storage: two.storage, options }).saveConfig({
        revision: (await configStore({ storage: two.storage, options }).readConfig()).revision,
        config: plain.config,
    });
    assert.deepEqual(saved.config, plain.config);
    assert.notEqual(saved.revision, plain.revision, "saved override state changes revision");
    assert.equal((await configStore({ storage: two.storage, options }).readConfig()).revision, saved.revision);
    await assert.rejects(
        configStore({ storage: two.storage, options }).saveConfig({ ...plain, config: plain.config }),
        /Reload before saving/,
    );

    const legacy = memory(validate({ cooldownSeconds: 90 }));
    const legacyRead = await configStore({ storage: legacy.storage, options: { cooldownSeconds: 90 } }).readConfig();
    const noneRead = await configStore({ storage: memory().storage, options: { cooldownSeconds: 90 } }).readConfig();
    assert.deepEqual(legacyRead.config, noneRead.config);
    assert.notEqual(legacyRead.revision, noneRead.revision, "legacy snapshot state changes revision");
});

test("invalid reset keys and empty reset lists are rejected without writing", async () => {
    const { data, storage } = memory();
    const store = configStore({ storage, options: {} });
    const initial = await store.readConfig();
    for (const resetOverrides of [[], ["bogus"], ["bogus:x"], ["agents:"], [""], [1] as unknown as string[]]) {
        await assert.rejects(
            store.saveConfig({ ...initial, config: initial.config, resetOverrides }),
            /Invalid reset selection/,
        );
    }
    await assert.rejects(
        store.saveConfig({ ...initial, config: initial.config, resetOverrides: "all" as unknown as string[] }),
        /Invalid reset selection/,
    );
    assert.equal(data.has("config"), false);
});

test("legacy cooldown reset lifts only cooldown while retaining masked rules", async () => {
    const saved = validate({ agents: { build: chainB }, cooldownSeconds: 300 });
    const options = {
        agents: { build: chainA, extra: chainA },
        providers: { p: ["a/one"] },
        cooldownSeconds: 90,
    };
    const { storage } = memory(saved);
    const store = configStore({ storage, options });
    const initial = await store.readConfig();
    const reset = await store.saveConfig({
        ...initial,
        config: initial.config,
        resetOverrides: ["cooldownSeconds"],
    });
    assert.equal(reset.config.cooldownSeconds, 90);
    assert.equal(reset.sources?.cooldownSeconds, "options");
    assert.deepEqual(reset.config.agents, { build: chainB });
    assert.equal(Object.hasOwn(reset.config.agents, "extra"), false);
    assert.equal(Object.hasOwn(reset.config.providers, "p"), false);
    assert.equal(reset.legacy, true);
});
