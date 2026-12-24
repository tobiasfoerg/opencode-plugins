import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { MAX_ATTEMPTED, cleanAttempted, failureReason, format, parseRef, temporary } from "../src/lib/chains.ts";
import type { Config } from "../src/lib/types.ts";
import { openServer, paths, unwrap, type Server } from "./plugin-host.ts";

const go = "opencode-go/deepseek-v4.1-flash";
const sol = "openai/gpt-6.2-sol";

type Prompted = NonNullable<Awaited<ReturnType<Server["prompt"]>>>;
function requireRequest(value: Prompted | null): Prompted {
    assert(value, "Expected a routed request");
    return value;
}

async function save(app: Server, change: (config: Config) => void) {
    const before = unwrap(await app.rpc.read());
    const config = structuredClone(before.config);
    change(config);
    const saved = unwrap(await app.rpc.save({ revision: before.revision, config }));
    return { before, saved };
}

function expireRoute(data: Map<string, unknown>, sessionID = "s") {
    const stored = structuredClone(data.get(`route/${sessionID}`)) as {
        pending?: { routes: { failed: Record<string, number> }[] };
        routes: { failed: Record<string, number> }[];
    };
    assert(stored, "Expected a persisted route");
    for (const record of [stored, ...(stored.pending ? [stored.pending] : [])]) {
        for (const route of record.routes) {
            route.failed = Object.fromEntries(Object.entries(route.failed).map(([ref]) => [ref, Date.now() - 1000]));
        }
    }
    data.set(`route/${sessionID}`, stored);
}

test("limit types and credit failures classify with human-readable reasons", () => {
    assert(temporary({ status: 200, type: "provider.chatgpt-limit" }));
    assert(temporary({ status: 403, type: "provider.free-limit" }));
    assert(temporary({ status: 402, type: "provider.unknown", message: "Insufficient credits" }));
    assert(temporary({ status: 400, type: "provider.quota" }));
    assert.equal(failureReason({ status: 200, type: "provider.chatgpt-limit" }), "ChatGPT usage limit reached");
    assert.equal(failureReason({ status: 429, type: "provider.quota" }), "Quota exceeded");
    assert.equal(failureReason({ status: 402, message: "Insufficient credits" }), "Insufficient credits");
    assert.equal(failureReason({ type: "provider.transport" }), "Network or transport failure");
    assert.equal(failureReason({ type: "provider.timeout" }), "Provider timed out");
    assert.equal(failureReason({ type: "provider.unknown" }), "Provider unavailable");
    assert.equal(failureReason({ type: "provider.rate-limit" }), "Rate limit reached");
    assert.equal(failureReason({ status: 429 }), "HTTP 429");
    const huge = Array.from({ length: 100 }, (_, index) => `opencode/m${index}`);
    const clean = cleanAttempted([...huge, `${sol}#high`, sol]);
    assert.equal(clean.length, MAX_ATTEMPTED);
    assert.equal(clean.at(-1), sol);
    assert.equal(clean.lastIndexOf(sol), clean.length - 1);
});

const OpenAIcases: {
    name: string;
    error: { status: number; type: string; message?: string };
    reason: string;
}[] = [
    {
        name: "provider.chatgpt-limit on HTTP 200",
        error: {
            status: 200,
            type: "provider.chatgpt-limit",
            message: "ChatGPT usage limit reached. Subscription Sharing usage limit exceeded.",
        },
        reason: "ChatGPT usage limit reached",
    },
    {
        name: "provider.quota",
        error: { status: 429, type: "provider.quota", message: "Quota exceeded: private-account-detail" },
        reason: "Quota exceeded",
    },
    {
        name: "insufficient credits",
        error: { status: 402, type: "provider.unknown", message: "Insufficient credits: private-account-detail" },
        reason: "Insufficient credits",
    },
];

for (const entry of OpenAIcases) {
    test(`configured OpenAI source ${entry.name} switches to the explicit OpenCode Go backup once`, async () => {
        const data = new Map<string, unknown>();
        const app = await openServer(data);
        try {
            const { before, saved } = await save(app, (config) => {
                config.patterns = { ...config.patterns, "openai/*": [`${go}#high`] };
            });
            assert.deepEqual(saved.config.agents, before.config.agents);
            assert.deepEqual(saved.config.patterns?.["opencode-go/*"], before.config.patterns?.["opencode-go/*"]);
            assert.deepEqual(saved.config.patterns?.["opencode/*"], before.config.patterns?.["opencode/*"]);
            assert.deepEqual(saved.config.patterns?.["openai/*"], [`${go}#high`]);

            app.sessions.s = { agent: "otherFree", model: parseRef(sol) };
            const source = requireRequest(await app.prompt("s", "otherFree"));
            assert.equal(format(source.model), sol);

            // Native retry proposed a delayed retry on the same OpenAI model.
            // Fallback switches once and schedules that switch immediately.
            const first = await app.failEvent(source, { retry: true, delay: 500 }, entry.error);
            assert.deepEqual(first.decision, { retry: true, delay: 0 });

            const backup = await app.request("s");
            assert.equal(format(backup.model), `${go}#high`);
            const status = await app.rpc.status({ sessionID: "s" });
            assert.equal(status.selected, `${go}#high`);
            assert.equal(status.preferred, sol);
            assert.equal(status.rule, "pattern:openai/*");
            assert.deepEqual(status.chain, [sol, `${go}#high`]);
            assert.equal(status.lastFailure?.model, sol);
            assert.equal(status.lastFailure?.reason, entry.reason);
            assert(!status.lastFailure?.reason.includes("private-account-detail"));
            assert(!status.lastFailure?.reason.includes("Subscription Sharing"));
            assert((status.cooldowns["openai/gpt-6.2-sol"] ?? 0) > Date.now());
            assert.deepEqual(status.attempted, [sol, go]);

            // Expire the cooldown mid-turn. The attempted set still blocks any revisit.
            expireRoute(data);
            const exhausted = await app.failEvent(
                backup,
                { retry: true, delay: 500 },
                { status: 503, type: "provider.internal" },
            );
            assert.deepEqual(exhausted.decision, { retry: false });
            assert.equal(format((await app.request("s")).model), `${go}#high`);
            const after = await app.rpc.status({ sessionID: "s" });
            assert.equal(after.selected, `${go}#high`);
            assert.equal(after.preferred, sol);
            assert.equal(after.lastFailure?.model, `${go}#high`);
            assert.equal(after.lastFailure?.reason, "HTTP 503");
            assert.deepEqual(after.attempted, [sol, go]);
        } finally {
            await app.close();
        }
    });
}

test("A-to-B-to-C keeps the original chain and origin, and exhaustion terminates cleanly", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        await save(app, (config) => {
            config.patterns = {
                ...config.patterns,
                "opencode/*": [sol, `${go}#high`],
                "openai/*": ["opencode/muse-ember-1.1-free#high"],
                "opencode-go/*": ["opencode/new#high"],
            };
        });
        const source = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(source.model), "opencode/new#high");

        const aRetry = await app.failEvent(
            source,
            { retry: true, delay: 500 },
            { status: 200, type: "provider.chatgpt-limit", message: "ChatGPT usage limit reached" },
        );
        assert.deepEqual(aRetry.decision, { retry: true, delay: 0 });
        const b = await app.request("s");
        assert.equal(format(b.model), sol);
        let status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.rule, "pattern:opencode/*");
        assert.equal(status.preferred, "opencode/new#high");
        assert.equal(status.selected, sol);
        assert.deepEqual(status.chain, ["opencode/new#high", sol, `${go}#high`]);
        let stored = structuredClone(data.get("route/s")) as {
            routes: { provider: string; source?: string; preferred: string; attempted?: string[] }[];
        };
        let route = stored.routes.find((item) => item.source === "opencode/new#high");
        assert(route);
        assert.equal(route.provider, "opencode");
        assert.equal(route.source, "opencode/new#high");
        assert.equal(route.preferred, "opencode/new#high");
        assert.deepEqual(route.attempted, ["opencode/new", sol]);

        // B matches openai/*, whose own backup is muse. Expire cooldowns mid-turn
        // and fail B: the original opencode/* chain must still choose C (Go).
        expireRoute(data);
        const bRetry = await app.failEvent(
            b,
            { retry: true, delay: 500 },
            { status: 200, type: "provider.chatgpt-limit", message: "ChatGPT usage limit reached" },
        );
        assert.deepEqual(bRetry.decision, { retry: true, delay: 0 });
        const c = await app.request("s");
        assert.equal(format(c.model), `${go}#high`);
        status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.rule, "pattern:opencode/*");
        assert.deepEqual(status.chain, ["opencode/new#high", sol, `${go}#high`]);
        assert.equal(status.preferred, "opencode/new#high");
        assert.equal(status.selected, `${go}#high`);
        assert.deepEqual(status.attempted, ["opencode/new", sol, go]);

        stored = structuredClone(data.get("route/s")) as typeof stored;
        route = stored.routes.find((item) => item.source === "opencode/new#high");
        assert(route);
        assert.equal(route.provider, "opencode");
        assert.equal(route.source, "opencode/new#high");
        assert.equal(route.preferred, "opencode/new#high");

        // C is Go. Expire cooldowns again; every original chain entry was
        // attempted, so no route applies and the retry stops cleanly.
        expireRoute(data);
        const exhausted = await app.failEvent(
            c,
            { retry: true, delay: 500 },
            { status: 503, type: "provider.internal" },
        );
        assert.deepEqual(exhausted.decision, { retry: false });
        assert.equal(format((await app.request("s")).model), `${go}#high`);
        status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.rule, "pattern:opencode/*");
        assert.deepEqual(status.chain, ["opencode/new#high", sol, `${go}#high`]);
        assert.equal(status.selected, `${go}#high`);
        assert.equal(status.preferred, "opencode/new#high");
        assert.deepEqual(status.attempted, ["opencode/new", sol, go]);
        assert.equal(status.lastFailure?.model, `${go}#high`);
        stored = structuredClone(data.get("route/s")) as typeof stored;
        route = stored.routes.find((item) => item.source === "opencode/new#high");
        assert(route);
        assert.equal(route.provider, "opencode");
        assert.equal(route.source, "opencode/new#high");
        assert.deepEqual(route.attempted, ["opencode/new", sol, go]);
    } finally {
        await app.close();
    }
});

test("new prompts reset attempted only at the turn boundary and respect cooldown recovery", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        await save(app, (config) => {
            config.cooldownSeconds = 1;
            config.patterns = {
                ...config.patterns,
                "opencode/*": [sol, `${go}#high`],
                "openai/*": ["opencode/muse-ember-1.1-free#high"],
            };
        });
        const a = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(await app.fail(a, undefined, { status: 429, type: "provider.rate-limit" }), true);
        assert.equal(format((await app.request("s")).model), sol);

        // The next genuine prompt resets attempted, but active cooldowns still
        // keep the preferred model out of this turn.
        const stillCooling = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(stillCooling.model), sol);
        let status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.rule, "pattern:opencode/*");
        assert.equal(status.selected, sol);
        assert.equal(status.preferred, "opencode/new#high");
        assert.deepEqual(status.attempted, [sol, "opencode/new"]);

        // Once the cooldown has elapsed, another new prompt recovers preferred A.
        expireRoute(data);
        const recovered = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(recovered.model), "opencode/new#high");
        status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, "opencode/new#high");
        assert.equal(status.preferred, null);
        assert.deepEqual(status.attempted, ["opencode/new"]);

        // Within this same new turn, retries walk B then C, never returning to A
        // even when its cooldown expires and even though attempted was reset.
        const retryB = await app.failEvent(
            recovered,
            { retry: true, delay: 500 },
            { status: 429, type: "provider.rate-limit" },
        );
        assert.deepEqual(retryB.decision, { retry: true, delay: 0 });
        const b = await app.request("s");
        assert.equal(format(b.model), sol);
        status = await app.rpc.status({ sessionID: "s" });
        assert.deepEqual(status.attempted, ["opencode/new", sol]);

        expireRoute(data);
        const retryC = await app.failEvent(b, { retry: true, delay: 500 }, { status: 503, type: "provider.internal" });
        assert.deepEqual(retryC.decision, { retry: true, delay: 0 });
        const c = await app.request("s");
        assert.equal(format(c.model), `${go}#high`);
        status = await app.rpc.status({ sessionID: "s" });
        assert.deepEqual(status.attempted, ["opencode/new", sol, go]);

        expireRoute(data);
        const exhausted = await app.failEvent(
            c,
            { retry: true, delay: 500 },
            { status: 503, type: "provider.internal" },
        );
        assert.deepEqual(exhausted.decision, { retry: false });
        assert.equal(format((await app.request("s")).model), `${go}#high`);
    } finally {
        await app.close();
    }
});

test("legacy persisted routes without attempted stay safe and bounded", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const initial = requireRequest(await app.prompt("s", "general"));
        assert.equal(await app.fail(initial), true);
        const stored = structuredClone(data.get("route/s")) as {
            routes: {
                agent: string;
                failed: Record<string, number>;
                lastFailure?: { model: string; reason: string; at: number };
                attempted?: string[];
            }[];
        };
        const legacy = stored.routes.find((route) => route.agent === "general");
        assert(legacy);
        delete legacy.attempted;
        legacy.lastFailure = { model: sol, reason: "HTTP 200", at: Date.now() - 1000 };
        legacy.failed["opencode-go/deepseek-v4.1-flash"] = Date.now() - 1000;
        data.set("route/s", stored);
        assert.equal((await app.rpc.status({ sessionID: "s" })).lastFailure?.reason, "Usage limit reached");

        const backup = await app.request("s");
        assert.equal(format(backup.model), paths.general[1]);
        const next = await app.fail(backup, { retry: true, delay: 500 });
        assert.equal(next, true);
        assert.equal(format((await app.request("s")).model), paths.general[2]);
        let status = await app.rpc.status({ sessionID: "s" });
        assert.deepEqual(status.attempted, [
            "opencode-go/deepseek-v4.1-flash",
            "opencode/deepseek-v4.1-flash-free",
            sol,
        ]);

        const solRequest = await app.request("s");
        const large = structuredClone(data.get("route/s")) as typeof stored;
        const record = large.routes.find((route) => route.agent === "general");
        assert(record);
        record.attempted = Array.from({ length: 100 }, (_, index) => `opencode/m${index}`);
        data.set("route/s", large);
        const exhausted = await app.failEvent(
            solRequest,
            { retry: true, delay: 500 },
            { status: 503, type: "provider.internal" },
        );
        assert.deepEqual(exhausted.decision, { retry: false });
        status = await app.rpc.status({ sessionID: "s" });
        assert(status.attempted);
        assert(status.attempted.length <= MAX_ATTEMPTED);
        const persisted = structuredClone(data.get("route/s")) as typeof stored;
        const persistedRoute = persisted.routes.find((route) => route.agent === "general");
        assert(persistedRoute?.attempted);
        assert(persistedRoute.attempted.length <= MAX_ATTEMPTED);
        assert.equal(persistedRoute.attempted.at(-1), sol);
    } finally {
        await app.close();
    }
});

test("prompt admission preserves persisted origin and active cooldowns when rules change", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const initial = requireRequest(await app.prompt("s", "explore"));
        assert.equal(format(initial.model), paths.explore[0]);
        assert.equal(await app.fail(initial), true);
        const backup = await app.request("s");
        assert.equal(format(backup.model), paths.explore[1]);

        await save(app, (config) => {
            delete config.agents.explore;
        });
        const next = requireRequest(await app.prompt("s", "explore"));
        assert.equal(format(next.model), sol);
        const status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.rule, "pattern:opencode-go/*");
        assert.equal(status.selected, sol);
        assert.equal(status.preferred, paths.explore[0]);
        assert.deepEqual(status.chain, [paths.explore[0], sol]);
        const stored = structuredClone(data.get("route/s")) as {
            routes: { agent: string; provider: string; source?: string; preferred: string }[];
        };
        const route = stored.routes.find((item) => item.agent === "explore");
        assert(route);
        assert.equal(route.provider, "opencode-go");
        assert.equal(route.source, paths.explore[0]);
        assert.equal(route.preferred, paths.explore[0]);
    } finally {
        await app.close();
    }
});

test("a failed switch on prompt recovery remains on the backup and recovers on the next prompt", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        await save(app, (config) => {
            config.cooldownSeconds = 1;
            config.patterns = { ...config.patterns, "opencode/*": [sol, `${go}#high`] };
        });
        const initial = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(await app.fail(initial), true);
        const backup = await app.request("s");
        assert.equal(format(backup.model), sol);
        expireRoute(data);

        app.before.switchModel = async () => {
            throw new Error("Injected cancellation");
        };
        await assert.rejects(app.prompt("s", "otherFree"), /Injected cancellation/);
        assert.equal(format((await app.request("s")).model), sol);
        let status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, sol);
        assert.equal(status.preferred, "opencode/new#high");
        assert.equal(status.rule, "pattern:opencode/*");

        delete app.before.switchModel;
        const recovered = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(recovered.model), "opencode/new#high");
        status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, "opencode/new#high");
        assert.deepEqual(status.attempted, ["opencode/new"]);
    } finally {
        await app.close();
    }
});
