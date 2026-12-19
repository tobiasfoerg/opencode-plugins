import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { format } from "../src/lib/chains.ts";
import { createServerCatalog } from "../src/lib/server-catalog.ts";
import type { ModelEntry } from "../src/lib/types.ts";
import { openServer, paths, unwrap } from "./plugin-host.ts";

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    const promise = new Promise<T>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 1500): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}.`)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

type Tracked<T> = {
    readonly done: boolean;
    completion: Promise<void>;
    wait(label: string): Promise<T>;
};

function track<T>(promise: Promise<T>): Tracked<T> {
    let outcome: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
    const completion = promise.then(
        (value) => {
            outcome = { ok: true, value };
        },
        (error: unknown) => {
            outcome = { ok: false, error };
        },
    );
    return {
        get done() {
            return outcome !== undefined;
        },
        completion,
        async wait(label: string) {
            await bounded(completion, label);
            if (!outcome) throw new Error(`No outcome for ${label}.`);
            if (!outcome.ok) throw outcome.error;
            return outcome.value;
        },
    };
}

async function flush() {
    await new Promise<void>((resolve) => setImmediate(resolve));
    await new Promise<void>((resolve) => setImmediate(resolve));
}

test("a prompt holds routing stable while switching so a concurrent save cannot commit stale rules", async () => {
    const app = await openServer();
    const entered = deferred();
    const release = deferred();
    let promptRun: Tracked<Awaited<ReturnType<typeof app.prompt>>> | undefined;
    let saving: Tracked<Awaited<ReturnType<typeof app.rpc.save>>> | undefined;
    try {
        const first = await bounded(app.prompt("s", "general"), "initial prompt");
        assert(first);
        assert.equal(await bounded(app.fail(first), "first retry"), true);
        const backup = await bounded(app.request("s"), "backup request");
        assert.equal(format(backup.model), paths.general[1]);

        const draft = unwrap(await bounded(app.rpc.read(), "initial settings"));
        const initial = structuredClone(draft.config);
        initial.agents.general = [paths.general[2]];
        const switched = unwrap(
            await bounded(app.rpc.save({ revision: draft.revision, config: initial }), "primary save"),
        );

        app.before.switchModel = async () => {
            delete app.before.switchModel;
            entered.resolve();
            await release.promise;
        };
        const promptTask = track(app.prompt("s", "general"));
        promptRun = promptTask;
        await bounded(entered.promise, "prompt switch to start");

        const next = structuredClone(switched.config);
        next.agents.general = [paths.simple[1]];
        const saveTask = track(app.rpc.save({ revision: switched.revision, config: next }));
        saving = saveTask;
        await flush();
        assert.equal(saveTask.done, false, "a save must wait for the prompt's in-progress model switch");

        release.resolve();
        const [request, savedResult] = await Promise.all([
            promptTask.wait("prompt after switch"),
            saveTask.wait("save after prompt switch"),
        ]);
        assert(request);
        const saved = unwrap(savedResult);
        assert.deepEqual(saved.config.agents.general, [paths.simple[1]]);

        const follow = await bounded(app.prompt("s", "general"), "next prompt");
        assert(follow);
        assert.equal(format(follow.model), paths.simple[1], "the next prompt uses the committed configuration");
    } finally {
        release.resolve();
        if (promptRun) await bounded(promptRun.completion, "cleanup prompt").catch(() => {});
        if (saving) await bounded(saving.completion, "cleanup save").catch(() => {});
        await app.close();
    }
});

test("a read from one location does not publish settings superseded by another location", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    const editor = await openServer(data);
    const entered = deferred();
    const release = deferred();
    let reading: Tracked<Awaited<ReturnType<typeof app.rpc.status>>> | undefined;
    try {
        app.sessions.s = { agent: "general" };
        const draft = unwrap(await bounded(editor.rpc.read(), "initial settings"));
        const next = structuredClone(draft.config);
        next.agents.general = [paths.general[2]];

        app.before.list = async () => {
            delete app.before.list;
            entered.resolve();
            await release.promise;
        };
        const readingTask = track(app.rpc.status({ sessionID: "s" }));
        reading = readingTask;
        await bounded(entered.promise, "first location catalog lookup");

        const saved = unwrap(
            await bounded(editor.rpc.save({ revision: draft.revision, config: next }), "other location save"),
        );
        assert.deepEqual(saved.config.agents.general, [paths.general[2]]);

        release.resolve();
        const result = await readingTask.wait("first location status");
        assert.deepEqual(
            result.chain,
            [paths.general[2]],
            "status must include the settings saved by the other location",
        );
    } finally {
        release.resolve();
        if (reading) await bounded(reading.completion, "cleanup status").catch(() => {});
        await app.close();
        await editor.close();
    }
});

test("reads and prompts started behind a queued save wait for its commit", async () => {
    const app = await openServer();
    const entered = deferred();
    const release = deferred();
    let retrying: Tracked<Awaited<ReturnType<typeof app.fail>>> | undefined;
    let saving: Tracked<Awaited<ReturnType<typeof app.rpc.save>>> | undefined;
    let reading: Tracked<Awaited<ReturnType<typeof app.rpc.read>>> | undefined;
    let following: Tracked<Awaited<ReturnType<typeof app.prompt>>> | undefined;
    try {
        const draft = unwrap(await bounded(app.rpc.read(), "initial settings"));
        const initial = await bounded(app.prompt("s", "general"), "initial prompt");
        assert(initial);

        app.before.switchModel = async () => {
            delete app.before.switchModel;
            entered.resolve();
            await release.promise;
        };
        const retryTask = track(app.fail(initial));
        retrying = retryTask;
        await bounded(entered.promise, "retry switch to start");

        const next = structuredClone(draft.config);
        next.agents.general = [paths.general[2]];
        const saveTask = track(app.rpc.save({ revision: draft.revision, config: next }));
        saving = saveTask;
        await flush();

        const readTask = track(app.rpc.read());
        reading = readTask;
        const promptTask = track(app.prompt("q", "general"));
        following = promptTask;
        await flush();
        assert.equal(readTask.done, false, "a read must not overtake a save queued before it");
        assert.equal(promptTask.done, false, "a prompt must not overtake a save queued before it");

        release.resolve();
        const [savedResult, readResult, request] = await Promise.all([
            saveTask.wait("queued save"),
            readTask.wait("queued read"),
            promptTask.wait("queued prompt"),
        ]);
        const saved = unwrap(savedResult);
        const read = unwrap(readResult);
        assert.deepEqual(saved.config.agents.general, [paths.general[2]]);
        assert.deepEqual(read.config.agents.general, [paths.general[2]]);
        assert(request);
        assert.equal(format(request.model), paths.general[2]);
        await retryTask.wait("blocked retry");
    } finally {
        release.resolve();
        if (retrying) await bounded(retrying.completion, "cleanup retry").catch(() => {});
        if (saving) await bounded(saving.completion, "cleanup save").catch(() => {});
        if (reading) await bounded(reading.completion, "cleanup read").catch(() => {});
        if (following) await bounded(following.completion, "cleanup prompt").catch(() => {});
        await app.close();
    }
});

test("a settings read never pairs a newly saved rule with old agent models while reload is in flight", async () => {
    const app = await openServer();
    const entered = deferred();
    const release = deferred();
    let saving: Tracked<Awaited<ReturnType<typeof app.rpc.save>>> | undefined;
    let reading: Tracked<Awaited<ReturnType<typeof app.rpc.read>>> | undefined;
    try {
        const draft = unwrap(await bounded(app.rpc.read(), "initial settings"));
        const next = structuredClone(draft.config);
        next.agents.general = [paths.general[2]];

        app.before.reload = async () => {
            delete app.before.reload;
            entered.resolve();
            await release.promise;
        };
        const saveTask = track(app.rpc.save({ revision: draft.revision, config: next }));
        saving = saveTask;
        await bounded(entered.promise, "agent reload to start");

        const readTask = track(app.rpc.read());
        reading = readTask;
        await flush();
        if (readTask.done) {
            const settings = unwrap(await readTask.wait("settings read"));
            assert.equal(settings.config.agents.general[0], paths.general[2]);
            assert.equal(settings.agentModels?.general, paths.general[2], "agent models must match the saved rule");
        }

        release.resolve();
        const [savedResult, settingsResult] = await Promise.all([
            saveTask.wait("save after reload"),
            readTask.wait("settings after reload"),
        ]);
        unwrap(savedResult);
        const settings = unwrap(settingsResult);
        assert.equal(settings.config.agents.general[0], paths.general[2]);
        assert.equal(settings.agentModels?.general, paths.general[2]);

        const final = unwrap(await bounded(app.rpc.read(), "final settings"));
        assert.equal(final.agentModels?.general, paths.general[2]);
    } finally {
        release.resolve();
        if (saving) await bounded(saving.completion, "cleanup save").catch(() => {});
        if (reading) await bounded(reading.completion, "cleanup read").catch(() => {});
        await app.close();
    }
});

test("a save returns its own committed settings when a later save finishes during its reload", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    const editor = await openServer(data);
    const entered = deferred();
    const release = deferred();
    let first: Tracked<Awaited<ReturnType<typeof app.rpc.save>>> | undefined;
    let second: Tracked<Awaited<ReturnType<typeof app.rpc.save>>> | undefined;
    try {
        unwrap(await bounded(app.rpc.read(), "initial app settings"));
        const draft = unwrap(await bounded(editor.rpc.read(), "initial editor settings"));
        const firstConfig = structuredClone(draft.config);
        firstConfig.cooldownSeconds = 11;

        app.before.list = async () => {
            delete app.before.list;
            entered.resolve();
            await release.promise;
        };
        const firstTask = track(app.rpc.save({ revision: draft.revision, config: firstConfig }));
        first = firstTask;
        await bounded(entered.promise, "first save catalog lookup");

        const secondDraft = unwrap(await bounded(editor.rpc.read(), "second editor settings"));
        assert.equal(secondDraft.config.cooldownSeconds, 11);
        const secondConfig = structuredClone(secondDraft.config);
        secondConfig.cooldownSeconds = 22;
        const secondTask = track(app.rpc.save({ revision: secondDraft.revision, config: secondConfig }));
        second = secondTask;
        const secondSaved = unwrap(await secondTask.wait("second save"));
        assert.equal(secondSaved.config.cooldownSeconds, 22);

        release.resolve();
        const firstSaved = unwrap(await firstTask.wait("first save"));
        assert.equal(firstSaved.config.cooldownSeconds, 11, "the first save must acknowledge the settings it wrote");
        const final = unwrap(await bounded(editor.rpc.read(), "final settings"));
        assert.equal(final.config.cooldownSeconds, 22);
    } finally {
        release.resolve();
        if (first) await bounded(first.completion, "cleanup first save").catch(() => {});
        if (second) await bounded(second.completion, "cleanup second save").catch(() => {});
        await app.close();
        await editor.close();
    }
});

test("a nested catalog refresh completing first is not overwritten by its older request", async () => {
    const gates = [deferred<ModelEntry[]>(), deferred<ModelEntry[]>()];
    let calls = 0;
    let nested = false;
    const source = createServerCatalog(
        () => gates[calls++].promise,
        () => nested,
    );
    const older = source.refresh();
    nested = true;
    const newer = source.refresh();
    nested = false;

    const latest = [{ providerID: "p", id: "latest", variants: [] }];
    const previous = [{ providerID: "p", id: "previous", variants: [] }];
    gates[1].resolve(latest);
    assert.deepEqual(await newer, latest);
    assert.deepEqual(source.recover(), latest);

    gates[0].resolve(previous);
    assert.deepEqual(await older, previous);
    assert.deepEqual(source.recover(), latest, "an older overlapping load must not replace the newer catalog");
});
