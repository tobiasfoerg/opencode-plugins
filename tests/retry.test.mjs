import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { format, parseRef } from "../plugins/fallback/src/lib/chains.ts";
import { openServer, paths } from "./plugin-host.ts";
import { pending } from "./pending-retry.ts";

test("a replacement and cooldown saved from another project during lookup apply to this retry", async () => {
    const data = new Map();
    const app = await openServer(data);
    const editor = await openServer(data);
    try {
        const request = await app.prompt("s", "general");
        const { config, revision } = structuredClone(await editor.rpc.read());
        config.agents.general = [paths.general[0], paths.simple[1]];
        config.cooldownSeconds = 120;
        let saved;
        app.before.list = async () => {
            saved = await editor.rpc.save({ config, revision });
        };
        const retry = await app.fail(request);
        assert.deepEqual(saved.config, config, saved.error);
        assert.equal(retry, true);
        assert.equal(format((await app.request("s")).model), paths.simple[1]);
        const { cooldowns, lastFailure } = await app.rpc.status({ sessionID: "s" });
        assert.equal(cooldowns[paths.general[0].split("#")[0]], lastFailure.at + 120000);
    } finally {
        await app.close();
        await editor.close();
    }
});

test("a save waits for an in-progress switch and route write, independent retries can overlap", async () => {
    const writes = [];
    const data = new (class extends Map {
        set(key, value) {
            writes.push(value.pending ? `prepare:${key}` : key);
            return super.set(key, value);
        }
    })();
    const app = await openServer(data);
    const editor = await openServer(data);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    try {
        const first = await app.prompt("one", "general");
        const second = await app.prompt("two", "explore");
        const { config, revision } = structuredClone(await editor.rpc.read());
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
        const saved = await saving;
        assert.deepEqual(saved.config, config, saved.error);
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
        const first = await app.prompt("s", "general");
        const manual = parseRef(paths.explore[0]);
        app.before.list = async () => {
            app.sessions.s.model = manual;
        };
        assert.equal(await app.fail(first), null);
        assert.deepEqual(app.sessions.s.model, manual);
        const { config, revision } = structuredClone(await app.rpc.read());
        config.disabled = { agents: ["general"], providers: [] };
        assert.deepEqual((await app.rpc.save({ config, revision })).config, config);
        const pinned = await app.prompt("s", "general");
        assert.equal(await app.fail(pinned, { retry: true, delay: 500 }), true);
        assert.deepEqual((await app.request("s")).model, manual);
    } finally {
        await app.close();
    }
});

test("a failed preparation vetoes a native retry before the session switches", async () => {
    const app = await openServer(
        new (class extends Map {
            set(key, value) {
                if (value.pending) throw new Error("Injected preparation failure");
                return super.set(key, value);
            }
        })(),
    );
    try {
        const request = await app.prompt("s", "general");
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
        assert.deepEqual((await app.prompt("s", "general")).model, manual);
    } finally {
        await app.close();
    }
});

test("missing switch confirmation stops the retry and retains automatic ownership", async () => {
    const { app, backup, revoke } = await pending();
    try {
        app.before.confirmation = () => {};
        assert.equal(await app.fail(backup, { retry: true, delay: 500 }), false);
        assert.equal(format(app.sessions.s.model), paths.general[2]);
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
        assert.equal(format(app.sessions.s.model), paths.general[2]);
        await revoke(true);
        await app.pin("s", backup.model);
        assert.deepEqual((await app.prompt("s", "general")).model, backup.model);
        assert.deepEqual((await app.prompt("s", "general")).model, backup.model);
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
            assert.equal(format(app.sessions.s.model), paths.general[2]);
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
            assert.deepEqual((await fresh.prompt("s", "general")).model, backup.model);
            assert.equal(data.rejectWrite, false);
            assert.equal(fresh.before.list, undefined);
            assert.deepEqual((await fresh.prompt("s", "general")).model, backup.model);
        } finally {
            await fresh.close();
        }
    });
}
