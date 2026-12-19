import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { format } from "../src/lib/chains.ts";
import { createServerCatalog, sameCatalog } from "../src/lib/server-catalog.ts";
import type { ModelEntry } from "../src/lib/types.ts";
import { openServer, paths, unwrap, type Server } from "./plugin-host.ts";

function gatedCatalog(app: Server) {
    let calls = 0;
    let enter!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const hook = async () => {
        calls += 1;
        app.before.list = hook;
        if (calls === 1) {
            enter();
            await gate;
        }
    };
    app.before.list = hook;
    return {
        started,
        release: () => release(),
        count: () => calls,
    };
}

function countedCatalog(app: Server) {
    let calls = 0;
    const hook = async () => {
        calls += 1;
        app.before.list = hook;
    };
    app.before.list = hook;
    return () => calls;
}

test("empty settings skip inventory until another project enables a rule", async () => {
    const data = new Map<string, unknown>([["config", {}]]);
    const app = await openServer(data);
    try {
        const lists = countedCatalog(app);
        const request = await app.prompt("s", "general");
        assert(request);
        assert.equal(await app.fail(request), null);
        assert.equal(lists(), 0);
        data.set("config", { agents: { general: paths.general } });
        const enabled = await app.prompt("s", "general");
        assert(enabled);
        assert.equal(format(enabled.model), paths.general[0]);
        assert.equal(lists(), 1);
    } finally {
        await app.close();
    }
});

test("concurrent reads and prompts share one catalog refresh within a location", async () => {
    const app = await openServer();
    try {
        app.sessions.a = { agent: "general" };
        app.sessions.b = { agent: "explore" };
        const catalog = gatedCatalog(app);
        const read = app.rpc.read();
        const general = app.rpc.status({ sessionID: "a" });
        const explore = app.rpc.status({ sessionID: "b" });
        const prompt = app.prompt("b", "explore");
        await catalog.started;
        await new Promise<void>((resolve) => setImmediate(resolve));
        catalog.release();
        const [settings, first, second, request] = await Promise.all([read, general, explore, prompt]);
        assert(!("error" in settings));
        assert.equal(first.agent, "general");
        assert.deepEqual(first.chain, paths.general);
        assert.equal(second.agent, "explore");
        assert.deepEqual(second.chain, paths.explore);
        assert(request);
        assert.equal(format(request.model), paths.explore[0]);
        assert.equal(catalog.count(), 1);
    } finally {
        await app.close?.();
    }
});

test("a save invalidates an in-flight catalog refresh without publishing stale settings", async () => {
    const app = await openServer();
    try {
        app.sessions.s = { agent: "general" };
        const draft = unwrap(await app.rpc.read());
        const catalog = gatedCatalog(app);
        const pendingStatus = app.rpc.status({ sessionID: "s" });
        await catalog.started;
        const nextConfig = structuredClone(draft.config);
        nextConfig.agents.general = [paths.general[0], paths.simple[1]];
        const saved = unwrap(await app.rpc.save({ revision: draft.revision, config: nextConfig }));
        assert.deepEqual(saved.config.agents.general, nextConfig.agents.general);
        assert.equal(catalog.count(), 2);
        catalog.release();
        const result = await pendingStatus;
        assert.deepEqual(result.chain, nextConfig.agents.general);
        assert.equal(catalog.count(), 2);
    } finally {
        await app.close?.();
    }
});

test("reset shares one reload, config read and route snapshot across prompt and status", async () => {
    const reads = { config: 0, route: 0 };
    class CountedStorage extends Map<string, unknown> {
        override get(key: string) {
            if (key === "config") reads.config += 1;
            else if (key === "route/s") reads.route += 1;
            return super.get(key);
        }
    }
    const app = await openServer(new CountedStorage());
    try {
        assert(await app.prompt("s", "general"));
        const lists = countedCatalog(app);
        reads.config = 0;
        reads.route = 0;
        const result = await app.rpc.reset({ sessionID: "s" });
        assert(!("error" in result));
        assert.equal(result.selected, paths.general[0]);
        assert.deepEqual(result.chain, paths.general);
        assert.equal(lists(), 1);
        assert.equal(reads.config, 1);
        assert.equal(reads.route, 1);
    } finally {
        await app.close?.();
    }
});

test("catalog source coalesces concurrent loads and invalidates without a TTL", async () => {
    let loads = 0;
    const releases: Array<() => void> = [];
    const source = createServerCatalog(() => {
        const index = ++loads;
        return new Promise<ModelEntry[]>((resolve) => {
            releases.push(() => resolve([{ providerID: "p", id: `m${index}`, variants: [] }]));
        });
    });
    const first = source.refresh();
    const duplicate = source.refresh();
    assert.equal(first, duplicate);
    assert.equal(loads, 1);
    source.invalidate();
    const second = source.refresh();
    assert.notEqual(second, first);
    assert.equal(loads, 2);
    releases[0]();
    await first;
    assert.equal(source.recover(), undefined);
    releases[1]();
    const fresh = await second;
    assert.deepEqual(fresh, [{ providerID: "p", id: "m2", variants: [] }]);
    assert.deepEqual(source.recover(), fresh);

    let attempts = 0;
    const flaky = createServerCatalog(async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("lookup failed");
        return [];
    });
    await assert.rejects(flaky.refresh(), /lookup failed/);
    assert.deepEqual(await flaky.refresh(), []);
    assert.equal(attempts, 2);
});

test("catalog equality compares entries and variants without serializing JSON", () => {
    const models = [{ providerID: "p", id: "m", variants: ["high", "low"] }];
    assert.equal(sameCatalog(models, structuredClone(models)), true);
    assert.equal(sameCatalog(models, [{ providerID: "p", id: "m", variants: ["low", "high"] }]), false);
    assert.equal(sameCatalog(models, [{ providerID: "p", id: "m", variants: ["high"] }]), false);
    assert.equal(sameCatalog(models, [{ providerID: "q", id: "m", variants: ["high", "low"] }]), false);
    assert.equal(sameCatalog(models, [{ providerID: "p", id: "n", variants: ["high", "low"] }]), false);
});
