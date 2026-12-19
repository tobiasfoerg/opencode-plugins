import assert from "node:assert/strict";
import { test, vi } from "vite-plus/test";
import { configStore, SAVE_BARRIER_TIMEOUT_MESSAGE, SAVE_BARRIER_TIMEOUT_MS } from "../src/lib/config.ts";
import { format, parseRef } from "../src/lib/chains.ts";
import type { Save } from "../src/lib/types.ts";
import { openServer, paths } from "./plugin-host.ts";

type Storage = Parameters<typeof configStore>[0]["storage"];

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function memoryStorage() {
    const values = new Map<string, unknown>();
    const writes: string[] = [];
    let gets = 0;
    let blockSet: { entered: () => void; release: Promise<void> } | undefined;
    const storage: Storage = {
        async get(key) {
            gets++;
            return structuredClone(values.get(key));
        },
        async set(key, value) {
            if (key === "config" && blockSet) {
                const block = blockSet;
                blockSet = undefined;
                block.entered();
                await block.release;
            }
            values.set(key, structuredClone(value));
            writes.push(key);
        },
        async remove(key) {
            values.delete(key);
        },
        async scan() {
            throw new Error("Unexpected scan");
        },
    } as Storage;
    return {
        storage,
        values,
        writes,
        gets: () => gets,
        resetGets: () => {
            gets = 0;
        },
        blockNextSet: () => {
            const entered = deferred();
            const release = deferred();
            blockSet = { entered: entered.resolve, release: release.promise };
            return { entered: entered.promise, release: release.resolve };
        },
    };
}

const options = {};

test("save waits for active readers from earlier write generations only", async () => {
    const memory = memoryStorage();
    const a = configStore({ storage: memory.storage, options });
    const b = configStore({ storage: memory.storage, options });
    const initial = await a.readConfig();
    const gate = deferred();
    const entered = deferred();
    const reader = a.withConfig(async (config) => {
        entered.resolve();
        await gate.promise;
        return config.cooldownSeconds;
    });
    await entered.promise;
    memory.resetGets();

    const save = b.saveConfig({ ...initial, config: { ...initial.config, cooldownSeconds: 7 } });
    await new Promise((done) => setImmediate(done));
    assert.equal(memory.gets(), 0, "save must not read or validate while a prior reader is active");
    assert.deepEqual(memory.writes, []);

    gate.resolve();
    assert.equal(await reader, 600);
    await save;
    assert.deepEqual(memory.writes, ["config"]);
    assert.equal((await a.readConfig()).config.cooldownSeconds, 7);

    const latest = await a.readConfig();
    const blocked = memory.blockNextSet();
    const nextSave = a.saveConfig({ ...latest, config: { ...latest.config, cooldownSeconds: 9 } });
    await blocked.entered;
    const afterSave = b.withConfig(async (config) => config.cooldownSeconds);
    const early = await Promise.race([
        afterSave.then((value) => `read:${value}`),
        new Promise<string>((resolve) => setImmediate(() => resolve("waiting"))),
    ]);
    assert.equal(early, "waiting", "reader started after a save must wait for that save");
    blocked.release();
    await nextSave;
    assert.equal(await afterSave, 9);
    assert.equal(memory.writes.length, 2);
});

test("a failed reader does not release its barrier until it settles and does not poison saves", async () => {
    const memory = memoryStorage();
    const editor = configStore({ storage: memory.storage, options });
    const initial = await editor.readConfig();
    const gate = deferred();
    const entered = deferred();
    const reader = editor.withConfig(async () => {
        entered.resolve();
        await gate.promise;
        throw new Error("reader failed");
    });
    const outcome = reader.then(
        () => "fulfilled",
        (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
    await entered.promise;
    const save = editor.saveConfig({ ...initial, config: { ...initial.config, cooldownSeconds: 3 } });
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(memory.writes, []);
    gate.resolve();
    assert.equal(await outcome, "reader failed");
    await save;
    assert.deepEqual(memory.writes, ["config"]);
    assert.equal((await editor.readConfig()).config.cooldownSeconds, 3);

    const stale = editor.saveConfig({ ...initial, config: { ...initial.config, cooldownSeconds: 4 } });
    await assert.rejects(stale, /Reload before saving/);
    const fresh = await editor.readConfig();
    await editor.saveConfig({ ...fresh, config: { ...fresh.config, cooldownSeconds: 5 } });
    assert.equal((await editor.readConfig()).config.cooldownSeconds, 5);
    assert.equal(memory.writes.length, 2);
});

test("a stalled reader bounds saves with a diagnostic without releasing the barrier", async () => {
    vi.useFakeTimers();
    try {
        const memory = memoryStorage();
        const timeoutMs = 250;
        const editor = configStore({ storage: memory.storage, options }, timeoutMs);
        const initial = await editor.readConfig();
        const gate = deferred();
        const reader = editor.withConfig(async () => {
            await gate.promise;
            return "done";
        });
        const first = editor.saveConfig({ ...initial, config: { ...initial.config, cooldownSeconds: 2 } });
        const firstOutcome = first.then(
            () => "saved",
            (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(timeoutMs);
        assert.equal(await firstOutcome, SAVE_BARRIER_TIMEOUT_MESSAGE);
        assert.deepEqual(memory.writes, [], "timed out save must not write later");

        const second = editor.saveConfig({ ...initial, config: { ...initial.config, cooldownSeconds: 4 } });
        const secondOutcome = second.then(
            () => "saved",
            (error: unknown) => (error instanceof Error ? error.message : "rejected"),
        );
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(timeoutMs);
        assert.equal(await secondOutcome, SAVE_BARRIER_TIMEOUT_MESSAGE);
        assert.deepEqual(memory.writes, [], "barrier remains closed across timed out saves");

        gate.resolve();
        assert.equal(await reader, "done");
        const fresh = await editor.readConfig();
        await editor.saveConfig({ ...fresh, config: { ...fresh.config, cooldownSeconds: 6 } });
        assert.equal((await editor.readConfig()).config.cooldownSeconds, 6);
        assert.deepEqual(memory.writes, ["config"], "only the save after the reader settled writes");
        assert.equal(memory.values.size, 1);
    } finally {
        vi.useRealTimers();
    }
});

test("a stalled switchModel rejects saves without releasing the barrier or overriding a manual pin", async () => {
    vi.useFakeTimers();
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const initial = await app.prompt("s", "general");
        if (!initial || !(await app.fail(initial))) throw new Error("Missing first retry");
        const backup = await app.request("s");
        if (format(backup.model) !== paths.general[1]) throw new Error("Wrong first backup");

        const draft = await app.rpc.read();
        if ("error" in draft) throw new Error(draft.error);
        const disabled = structuredClone(draft.config);
        disabled.disabled = { agents: ["general"], providers: [] };

        const entered = deferred();
        const release = deferred();
        app.before.switchModel = async () => {
            delete app.before.switchModel;
            entered.resolve();
            await release.promise;
        };
        const retry = app.fail(backup, { retry: true, delay: 500 });
        await entered.promise;

        const manual = paths.otherGo[0];
        await app.pin("s", parseRef(manual));
        assert.equal(format(app.sessions.s.model!), manual);

        const first = app.rpc.save({ revision: draft.revision, config: disabled });
        const firstOutcome = first.then((result) => ("error" in result ? result.error : "saved"));
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(SAVE_BARRIER_TIMEOUT_MS);
        assert.equal(await firstOutcome, SAVE_BARRIER_TIMEOUT_MESSAGE);
        assert.equal(data.has("config"), false, "stalled save must not commit revocation");

        const second = app.rpc.save({ revision: draft.revision, config: disabled });
        const secondOutcome = second.then((result) => ("error" in result ? result.error : "saved"));
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(SAVE_BARRIER_TIMEOUT_MS);
        assert.equal(await secondOutcome, SAVE_BARRIER_TIMEOUT_MESSAGE);
        assert.equal(data.has("config"), false, "barrier stays closed while switch is pending");

        release.resolve();
        assert.equal(await retry, false);
        assert.equal(format(app.sessions.s.model!), manual, "late switch must restore the manual pin");

        const saved = await app.rpc.save({ revision: draft.revision, config: disabled });
        if ("error" in saved) throw new Error(saved.error);
        const readBack = await app.rpc.read();
        if ("error" in readBack) throw new Error(readBack.error);
        assert.equal(readBack.config.disabled?.agents?.[0], "general");
        const next = await app.prompt("s", "general");
        assert.equal(next && format(next.model), manual);
    } finally {
        vi.useRealTimers();
        await app.close?.();
    }
});

test("late save after a timed out barrier requires a fresh revision", async () => {
    vi.useFakeTimers();
    try {
        const memory = memoryStorage();
        const editor = configStore({ storage: memory.storage, options }, 100);
        const initial = await editor.readConfig();
        const gate = deferred();
        const reader = editor.withConfig(async () => {
            await gate.promise;
        });
        const stalled = editor.saveConfig({ ...initial, config: { ...initial.config, cooldownSeconds: 8 } });
        const outcome = stalled.then(
            () => 0,
            (error: unknown) => (error instanceof Error && error.message === SAVE_BARRIER_TIMEOUT_MESSAGE ? 1 : 2),
        );
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(100);
        assert.equal(await outcome, 1);
        gate.resolve();
        await reader;
        const fresh = await editor.readConfig();
        assert.equal(fresh.revision, initial.revision, "rejected save did not change the revision");
        await assert.rejects(
            editor.saveConfig({
                ...initial,
                revision: "stale",
                config: { ...initial.config, cooldownSeconds: 9 },
            } as Save),
            /Reload before saving/,
        );
        await editor.saveConfig({ ...fresh, config: { ...fresh.config, cooldownSeconds: 9 } });
        assert.equal((await editor.readConfig()).config.cooldownSeconds, 9);
    } finally {
        vi.useRealTimers();
    }
});
