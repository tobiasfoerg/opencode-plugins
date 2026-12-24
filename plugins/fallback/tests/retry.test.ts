import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { format, parseRef } from "../src/lib/chains.ts";
import { openServer, paths, unwrap, type Server } from "./plugin-host.ts";
import { pending } from "./pending-retry.ts";

type Prompted = NonNullable<Awaited<ReturnType<Server["prompt"]>>>;
function requireRequest(value: Prompted | null): Prompted {
    assert(value, "Expected a routed request");
    return value;
}
function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
        resolve = done;
    });
    return { promise, resolve };
}

test("a content filter vetoes native retry even on HTTP 200 without touching the route", async () => {
    const app = await openServer(new Map());
    try {
        const request = requireRequest(await app.prompt("s", "general"));
        const before = await app.rpc.status({ sessionID: "s" });
        for (const status of [200, 429, 503]) {
            assert.equal(
                await app.fail(request, { retry: true, delay: 0 }, { status, type: "provider.content-filter" }),
                false,
            );
        }
        assert.deepEqual(await app.rpc.status({ sessionID: "s" }), before);
    } finally {
        await app.close();
    }
});

test("a replacement and cooldown saved from another project during lookup apply to this retry", async () => {
    const data = new Map();
    const app = await openServer(data);
    const editor = await openServer(data);
    try {
        const request = requireRequest(await app.prompt("s", "general"));
        const { config, revision } = structuredClone(unwrap(await editor.rpc.read()));
        config.agents.general = [paths.general[0], paths.simple[1]];
        config.cooldownSeconds = 120;
        let saved: Awaited<ReturnType<typeof editor.rpc.save>> | undefined;
        app.before.list = async () => {
            saved = await editor.rpc.save({ config, revision });
        };
        const retry = await app.fail(request);
        assert(saved);
        const savedSettings = unwrap(saved);
        assert.deepEqual(savedSettings.config, config);
        assert.equal(retry, true);
        assert.equal(format((await app.request("s")).model), paths.simple[1]);
        const status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.cooldowns[paths.general[0].split("#")[0]], status.lastFailure!.at + 120000);
    } finally {
        await app.close();
        await editor.close();
    }
});

test("a save waits for an in-progress switch and route write, independent retries can overlap", async () => {
    const writes: string[] = [];
    const data = new (class extends Map<string, unknown> {
        set(key: string, value: unknown) {
            const pending = value && typeof value === "object" && "pending" in value && !!value.pending;
            writes.push(pending ? `prepare:${key}` : key);
            return super.set(key, value);
        }
    })();
    const app = await openServer(data);
    const editor = await openServer(data);
    const started = deferred();
    const release = deferred();
    try {
        const first = requireRequest(await app.prompt("one", "general"));
        const second = requireRequest(await app.prompt("two", "explore"));
        const { config, revision } = structuredClone(unwrap(await editor.rpc.read()));
        config.agents.general = [paths.general[0]];
        app.before.switchModel = async (id) => {
            if (id !== "one") return;
            started.resolve();
            await release.promise;
        };
        const switching = app.fail(first);
        await started.promise;
        assert.equal(await app.fail(second), true);
        const saving = editor.rpc.save({ config, revision });
        // Let all unblocked in-memory operations finish before releasing the switch.
        await new Promise((resolve) => setImmediate(resolve));
        release.resolve();
        assert.equal(await switching, true);
        const saved = unwrap(await saving);
        assert.deepEqual(saved.config, config);
        assert.deepEqual(writes, ["prepare:route/one", "prepare:route/two", "route/two", "route/one", "config"]);
        await assert.rejects(app.request("one"), /Fallback selection changed/);
    } finally {
        release.resolve();
        await app.close();
        await editor.close();
    }
});

test("a manual variant change during lookup wins and keeps its native retry policy", async () => {
    const app = await openServer();
    try {
        const first = requireRequest(await app.prompt("s", "general"));
        const manual = parseRef(paths.explore[0]);
        app.before.list = async () => {
            app.sessions.s.model = manual;
        };
        assert.equal(await app.fail(first), null);
        assert.deepEqual(app.sessions.s.model, manual);
        const { config, revision } = structuredClone(unwrap(await app.rpc.read()));
        config.disabled = { agents: ["general"], providers: [] };
        assert.deepEqual(unwrap(await app.rpc.save({ config, revision })).config, config);
        const pinned = requireRequest(await app.prompt("s", "general"));
        assert.equal(await app.fail(pinned, { retry: true, delay: 500 }), true);
        assert.deepEqual((await app.request("s")).model, manual);
    } finally {
        await app.close();
    }
});

test("a failed preparation vetoes a native retry before the session switches", async () => {
    const app = await openServer(
        new (class extends Map<string, unknown> {
            set(key: string, value: unknown) {
                if (value && typeof value === "object" && "pending" in value && value.pending) {
                    throw new Error("Injected preparation failure");
                }
                return super.set(key, value);
            }
        })(),
    );
    try {
        const request = requireRequest(await app.prompt("s", "general"));
        assert.equal(await app.fail(request, { retry: true, delay: 500 }), false);
        assert.equal(app.sessions.s.model, undefined);
        assert.equal(format((await app.request("s")).model), paths.general[0]);
    } finally {
        await app.close();
    }
});

test("a delayed model-selected event restores a manual pin displaced inside switchModel", async () => {
    const { app, backup } = await pending();
    try {
        const manual = parseRef(paths.explore[1]);
        app.before.switchModel = async () => {
            delete app.before.switchModel;
            app.sessions.s.model = manual;
        };
        app.before.confirmation = (publish) => {
            delete app.before.confirmation;
            setImmediate(publish);
        };
        assert.equal(await app.fail(backup, { retry: true, delay: 500 }), false);
        assert.deepEqual(app.sessions.s.model, manual);
        const result = await app.prompt("s", "general");
        assert(result);
        assert.deepEqual(result.model, manual);
    } finally {
        await app.close();
    }
});

test("missing switch confirmation stops the retry and retains automatic ownership", async () => {
    const { app, backup, revoke } = await pending();
    try {
        app.before.confirmation = () => {};
        assert.equal(await app.fail(backup, { retry: true, delay: 500 }), false);
        const model = app.sessions.s.model;
        assert(model);
        assert.equal(format(model), paths.general[2]);
        await revoke(false);
        await assert.rejects(app.request("s"), /Fallback selection changed/);
        assert.equal(await app.prompt("s", "general"), null);
    } finally {
        await app.close();
    }
});

test("returning to the previous backup after a failed write preserves the manual variant without a reload", async () => {
    const { app, data, backup, revoke } = await pending();
    try {
        data.rejectWrite = true;
        assert.equal(await app.fail(backup, { retry: true, delay: 500 }), false);
        const model = app.sessions.s.model;
        assert(model);
        assert.equal(format(model), paths.general[2]);
        await revoke(true);
        await app.pin("s", backup.model);
        const first = await app.prompt("s", "general");
        assert(first);
        assert.deepEqual(first.model, backup.model);
        const second = await app.prompt("s", "general");
        assert(second);
        assert.deepEqual(second.model, backup.model);
        const status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.disabled, true);
        assert.equal(status.preferred, null);
    } finally {
        await app.close();
    }
});

for (const timing of ["late event", "failed recovery write"]) {
    test(`manual return after reload survives a ${timing}`, async () => {
        const { app, data, backup, revoke } = await pending();
        try {
            data.rejectWrite = true;
            assert.equal(await app.fail(backup, { retry: true, delay: 500 }), false);
            const model = app.sessions.s.model;
            assert(model);
            assert.equal(format(model), paths.general[2]);
            await revoke(true);
        } finally {
            await app.close();
        }
        const fresh = await openServer(data);
        try {
            fresh.sessions.s = structuredClone(app.sessions.s);
            await assert.rejects(fresh.request("s"), /Fallback selection changed/);
            if (timing === "late event") {
                fresh.before.confirmation = (publish) => {
                    delete fresh.before.confirmation;
                    fresh.before.list = publish;
                };
            } else data.rejectWrite = true;
            await fresh.pin("s", backup.model);
            const first = await fresh.prompt("s", "general");
            assert(first);
            assert.deepEqual(first.model, backup.model);
            assert.equal(data.rejectWrite, false);
            assert.equal(fresh.before.list, undefined);
            const second = await fresh.prompt("s", "general");
            assert(second);
            assert.deepEqual(second.model, backup.model);
        } finally {
            await fresh.close();
        }
    });
}
