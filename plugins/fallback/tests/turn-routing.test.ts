import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
    MAX_ATTEMPTED,
    billingExhaustion,
    cleanAttempted,
    failureReason,
    format,
    parseRef,
    temporary,
} from "../src/lib/chains.ts";
import type { Config } from "../src/lib/types.ts";
import { unsafeRetry } from "../src/lib/billing.ts";
import { openServer, paths, unwrap, type Server } from "./plugin-host.ts";

const go = "opencode-go/deepseek-v4.1-flash";
const sol = "openai/gpt-6.2-sol";
const creditError = {
    status: 402,
    type: "provider.unknown",
    code: "insufficient_quota",
    message: "raw-secret-credits",
} as const;
const accountError = {
    status: 402,
    type: "provider.unknown",
    code: "billing_account_exhausted",
    message: "raw-secret-account",
} as const;
const creditBody = JSON.stringify({
    type: "error",
    error: {
        type: "insufficient_quota",
        code: "insufficient_quota",
        message: "raw-secret-credits",
    },
});
const budgetConflictBody = JSON.stringify({
    type: "error",
    error: {
        code: "insufficient_quota",
        type: "insufficient_quota",
        message: "raw-secret-budget",
        details: [
            {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "BudgetLimitError",
                metadata: { coverage: "all", resetsAt: new Date(Date.now() + 120000).toISOString() },
            },
        ],
    },
    metadata: { coverage: "all", resetsAt: new Date(Date.now() + 120000).toISOString() },
});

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
    assert(temporary({ status: 402, type: "provider.free-limit" }));
    assert(!temporary({ status: 403, type: "provider.free-limit" }));
    assert(billingExhaustion({ status: 402, type: "provider.unknown", message: "Insufficient credits" }));
    assert(!temporary({ status: 402, type: "provider.unknown", message: "Insufficient credits" }));
    assert(!temporary({ status: 400, type: "provider.quota" }));
    assert.equal(failureReason({ status: 200, type: "provider.chatgpt-limit" }), "ChatGPT usage limit reached");
    assert.equal(failureReason({ status: 429, type: "provider.quota" }), "Quota exceeded");
    assert.equal(failureReason({ status: 402, message: "Insufficient credits" }), "Insufficient credits");
    assert.equal(failureReason({ status: 402 }), "HTTP 402");
    assert.equal(failureReason({ status: 402, code: "billing_account_exhausted" }), "Provider account unavailable");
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
    error: { status: number; type?: string; message?: string; code?: string; response?: { body: string } };
    reason: string;
    billing?: boolean;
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
        name: "structured insufficient_quota",
        error: {
            status: 429,
            type: "provider.unknown",
            response: { body: creditBody },
        },
        reason: "Insufficient credits",
        billing: true,
    },
    {
        name: "exact insufficient credits message",
        error: { status: 402, type: "provider.unknown", message: "Insufficient credits" },
        reason: "Insufficient credits",
        billing: true,
    },
    {
        name: "structured account billing",
        error: { status: 402, type: "provider.unknown", code: "billing_account_exhausted" },
        reason: "Provider account unavailable",
        billing: true,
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
            let status = await app.rpc.status({ sessionID: "s" });
            assert.equal(status.selected, `${go}#high`);
            assert.equal(status.preferred, sol);
            assert.equal(status.rule, "pattern:openai/*");
            assert.deepEqual(status.chain, [sol, `${go}#high`]);
            assert.equal(status.lastFailure?.model, sol);
            assert.equal(status.lastFailure?.reason, entry.reason);
            assert(!status.lastFailure?.reason.includes("private-account-detail"));
            assert(!status.lastFailure?.reason.includes("Subscription Sharing"));
            assert.doesNotMatch(JSON.stringify(status), /raw-secret/);
            assert.deepEqual(status.attempted, [sol, go]);
            if (entry.billing) {
                // Billing exhaustion is not a timed cooldown and stays skipped
                // on the next prompt instead of blindly retrying OpenAI.
                assert.deepEqual(status.cooldowns, {});
                const next = requireRequest(await app.prompt("s", "otherFree"));
                assert.equal(format(next.model), `${go}#high`);
                status = await app.rpc.status({ sessionID: "s" });
                assert.deepEqual(status.attempted, [go, sol]);
                const exhausted = await app.failEvent(
                    next,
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
                assert.deepEqual(after.cooldowns, { [`${go}`]: after.lastFailure!.at + 600000 });
            } else {
                assert((status.cooldowns["openai/gpt-6.2-sol"] ?? 0) > Date.now());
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
            }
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

test("billing exhaustion requires explicit fallback opt-in and advances through the configured chain", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        // Without an explicit chain, Fallback must neither add Go/free backups
        // nor let a native retry blindly reuse the unpaid OpenAI model.
        app.sessions.s = { agent: "otherFree", model: parseRef(sol) };
        const source = requireRequest(await app.prompt("s", "otherFree"));
        const noChain = await app.failEvent(source, { retry: true, delay: 500 }, creditError);
        assert.deepEqual(noChain.decision, { retry: false });
        assert.equal(format((await app.request("s")).model), sol);
        await app.emit("session.execution.failed", { sessionID: "s" });
        const [noChainNotice] = app.messages.filter((message) => message.sessionID === "s");
        assert(noChainNotice);
        assert.match(noChainNotice.description ?? "", /Fallback stopped for otherFree: Insufficient credits/);
        assert.match(noChainNotice.description ?? "", /No usable fallback chain/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret|private-account-detail/);

        // Saving an explicit order is the opt-in. Billing exhaustion skips the
        // whole OpenAI provider without a cooldown, then follows the saved chain.
        const { before, saved } = await save(app, (config) => {
            config.agents.otherFree = [sol, paths.general[1], `${go}#high`];
        });
        assert.deepEqual(saved.config.agents.otherFree, [sol, paths.general[1], `${go}#high`]);
        assert.deepEqual(saved.config.patterns, before.config.patterns);
        app.sessions.r = { agent: "otherFree", model: parseRef(sol) };
        const primary = requireRequest(await app.prompt("r", "otherFree"));
        assert.equal(format(primary.model), sol);
        const retry = await app.failEvent(primary, { retry: true, delay: 500 }, creditError);
        assert.deepEqual(retry.decision, { retry: true, delay: 0 });
        const free = await app.request("r");
        assert.equal(format(free.model), paths.general[1]);
        let status = await app.rpc.status({ sessionID: "r" });
        assert.equal(status.selected, paths.general[1]);
        assert.equal(status.preferred, sol);
        assert.deepEqual(status.chain, [sol, paths.general[1], `${go}#high`]);
        assert.deepEqual(status.cooldowns, {});
        assert.equal(status.lastFailure?.reason, "Insufficient credits");
        assert.deepEqual(status.attempted, [sol, "opencode/deepseek-v4.1-flash-free"]);
        const stored = structuredClone(data.get("route/r")) as {
            routes: { billing?: { providers: string[]; models: string[] } }[];
        };
        assert.deepEqual(stored.routes[0].billing?.providers, ["openai"]);

        // A transient failure still consumes a cooldown and advances to the
        // explicit final Go candidate in the configured order.
        const freeFailed = await app.failEvent(
            free,
            { retry: true, delay: 500 },
            { status: 503, type: "provider.internal" },
        );
        assert.deepEqual(freeFailed.decision, { retry: true, delay: 0 });
        const goRequest = await app.request("r");
        assert.equal(format(goRequest.model), `${go}#high`);
        status = await app.rpc.status({ sessionID: "r" });
        assert.equal(status.selected, `${go}#high`);
        assert.equal(status.preferred, sol);
        assert.equal(status.cooldowns["opencode/deepseek-v4.1-flash-free"]! > Date.now(), true);
        assert.equal(status.cooldowns["openai/gpt-6.2-sol"], undefined);
        assert.equal(status.lastFailure?.reason, "HTTP 503");
        assert.deepEqual(status.attempted, [sol, "opencode/deepseek-v4.1-flash-free", go]);
    } finally {
        await app.close();
    }
});

test("a failed catalog lookup cannot leave a native billing retry enabled", async () => {
    const app = await openServer(new Map());
    try {
        const request = requireRequest(await app.prompt("s", "general"));
        let attempted = false;
        app.before.list = async () => {
            attempted = true;
            throw new Error("private diagnostic");
        };
        const event = await app.failEvent(request, { retry: true, delay: 500 }, creditError);
        assert(attempted);
        assert.deepEqual(event.decision, { retry: false });
        assert.doesNotMatch(JSON.stringify(app.messages), /private diagnostic/);
    } finally {
        await app.close();
    }
});

test("structured account billing failures do not tell the user to buy credits", async () => {
    const app = await openServer(new Map());
    try {
        await save(app, (config) => {
            config.agents.otherFree = [sol];
        });
        app.sessions.s = { agent: "otherFree", model: parseRef(sol) };
        const request = requireRequest(await app.prompt("s", "otherFree"));
        const event = await app.failEvent(request, { retry: true, delay: 500 }, accountError);
        assert.deepEqual(event.decision, { retry: false });
        await assert.rejects(app.prompt("s", "otherFree"), /billing or account issue/);
        assert.doesNotMatch(JSON.stringify(app.messages), /add credits|out of billing credits/i);
    } finally {
        await app.close();
    }
});

test("ambiguous refusals and unsafe failures veto retries without fallback, skip, cooldown or explain drift", async () => {
    const cases: { label: string; error: Record<string, unknown> }[] = [
        { label: "bare 402", error: { status: 402 } },
        { label: "bare 401", error: { status: 401 } },
        { label: "bare 403", error: { status: 403 } },
        ...[429, 402].flatMap((status) =>
            [
                { choices: [{ finish_reason: "content_filter" }] },
                { error: "invalid_grant" },
                { error: { code: "invalid_access_token" } },
                { gateway: { upstream: { finishReason: "content_filter" } } },
            ].map((body) => ({
                label: `refusal in ${JSON.stringify(body)} at ${status}`,
                error: {
                    status,
                    ...(status === 402 ? { code: "insufficient_quota" } : {}),
                    response: { body: JSON.stringify(body) },
                },
            })),
        ),
        { label: "provider auth", error: { status: 429, type: "provider.auth", message: "raw-secret-auth" } },
        {
            label: "invalid api key",
            error: { status: 429, type: "provider.unknown", message: "Incorrect API key raw-secret-key" },
        },
        { label: "provider quota alone", error: { status: 429, type: "provider.quota", message: "quota" } },
        {
            label: "ambiguous credit details",
            error: { status: 402, type: "provider.unknown", message: "Insufficient credits: raw-secret-detail" },
        },
        {
            label: "policy credits conflict",
            error: {
                status: 402,
                type: "provider.content-filter",
                message: "Insufficient credits raw-secret-policy",
            },
        },
        {
            label: "filter wording",
            error: { status: 503, type: "provider.unknown", message: "content_filter raw-secret-filter" },
        },
        {
            label: "cancelled",
            error: { status: 503, type: "provider.unknown", message: "request cancelled raw-secret-cancel" },
        },
        {
            label: "auth credits conflict",
            error: { status: 429, type: "provider.auth", code: "insufficient_quota" },
        },
        {
            label: "policy credits body conflict",
            error: {
                status: 429,
                type: "provider.unknown",
                response: {
                    body: JSON.stringify({
                        error: {
                            code: "insufficient_quota",
                            type: "content_filter",
                            message: "raw-secret-policy",
                        },
                    }),
                },
            },
        },
        ...([401, 402, 403] as const).map((code) => ({
            label: `numeric nested error.code ${code}`,
            error: {
                status: 429,
                type: "provider.unknown",
                response: { body: JSON.stringify({ error: { code, message: `raw-secret-${code}` } }) },
            },
        })),
        {
            label: "error.status CANCELLED with credit code",
            error: {
                status: "CANCELLED",
                type: "provider.unknown",
                code: "insufficient_quota",
                message: "raw-secret-cancelled",
            },
        },
        {
            label: "error.status PERMISSION_DENIED with credit code",
            error: {
                status: "PERMISSION_DENIED",
                type: "provider.unknown",
                code: "insufficient_quota",
                message: "raw-secret-denied",
            },
        },
        {
            label: "token_expired",
            error: {
                status: 429,
                type: "provider.unknown",
                code: "token_expired",
                message: "raw-secret-token",
            },
        },
        {
            label: "promptFeedback blockReason SAFETY with credit code",
            error: {
                status: 429,
                type: "provider.unknown",
                code: "insufficient_quota",
                response: {
                    body: JSON.stringify({
                        error: { code: "insufficient_quota", message: "raw-secret-safety" },
                        promptFeedback: { blockReason: "SAFETY" },
                    }),
                },
            },
        },
        {
            label: "embedded metadata.raw content_filter with credit code",
            error: {
                status: 429,
                type: "provider.unknown",
                code: "insufficient_quota",
                response: {
                    body: JSON.stringify({
                        error: {
                            code: "insufficient_quota",
                            metadata: { raw: "content_filter raw-secret-metadata" },
                        },
                    }),
                },
            },
        },
    ];
    for (const { label, error } of cases) {
        assert(unsafeRetry(error), `${label}: unsafe classification`);
        const data = new Map<string, unknown>();
        const app = await openServer(data);
        try {
            await save(app, (config) => {
                config.agents.otherFree = [sol, `${go}#high`];
            });
            app.sessions.s = { agent: "otherFree", model: parseRef(sol) };
            const source = requireRequest(await app.prompt("s", "otherFree"));
            assert.equal(format(source.model), sol, label);
            const beforeStatus = await app.rpc.status({ sessionID: "s" });
            const beforeStorage = JSON.stringify([...data.entries()]);
            let switches = 0;
            app.before.switchModel = async () => {
                switches++;
            };
            const event = await app.failEvent(source, { retry: true, delay: 500 }, error);
            assert.deepEqual(event.decision, { retry: false }, `${label}: veto native retry`);
            assert.equal(switches, 0, `${label}: no model switch`);
            assert.equal(JSON.stringify([...data.entries()]), beforeStorage, `${label}: storage untouched`);
            assert.deepEqual(await app.rpc.status({ sessionID: "s" }), beforeStatus, `${label}: status untouched`);
            const still = await app.request("s");
            assert.equal(format(still.model), sol, `${label}: no cross-provider call`);
            const command = app.commands.find((entry) => entry.name === "fallback");
            assert(command, `${label}: explain command`);
            await command.execute({ sessionID: "s", prompt: { text: "explain" } });
            assert.equal(app.messages.length, 1, `${label}: only explanation notice`);
            const notice = app.messages[0];
            const text = notice.description ?? "";
            assert.match(text, /^Selected: openai\/gpt-6\.2-sol$/m, `${label}: selected`);
            assert.match(
                text,
                /^Next prompt: openai\/gpt-6\.2-sol \(current selection is eligible\)$/m,
                `${label}: prediction`,
            );
            assert.doesNotMatch(text, /skipped:|billing\/account skip|timed cooldown/i, `${label}: no invented skip`);
            assert.doesNotMatch(text, /raw-secret/, `${label}: sanitized explanation`);
            assert.equal(JSON.stringify([...data.entries()]), beforeStorage, `${label}: explain read-only`);
            const admitted = requireRequest(await app.prompt("s", "otherFree"));
            assert.equal(format(admitted.model), sol, `${label}: admission honors selection`);
            assert.equal(switches, 0, `${label}: admission performs no cross-provider switch`);
        } finally {
            await app.close();
        }
    }
});

test("explicit resettable budget and typed transient conflicts beat credit codes and stay temporary", async () => {
    for (const entry of [
        {
            label: "typed transient",
            error: {
                status: 429,
                type: "provider.rate-limit",
                message: "Rate limit reached raw-secret-rate",
                response: { body: creditBody },
            },
            reason: "HTTP 429",
        },
        {
            label: "workspace budget",
            error: {
                status: 429,
                type: "provider.budget-limit",
                message: "Workspace usage limit reached. Model use is paused until the limit resets.",
                response: { body: budgetConflictBody },
            },
            reason: "Workspace usage limit",
        },
        {
            label: "resets_at conflict",
            error: {
                status: 429,
                type: "provider.unknown",
                code: "insufficient_quota",
                message: "raw-secret-reset",
                resets_at: new Date(Date.now() + 120000).toISOString(),
            },
            reason: "HTTP 429",
        },
        {
            label: "nested metadata resets_at conflict",
            error: {
                status: 429,
                type: "provider.unknown",
                message: "raw-secret-reset-metadata",
                response: {
                    body: JSON.stringify({
                        error: {
                            code: "insufficient_quota",
                            metadata: { resets_at: new Date(Date.now() + 120000).toISOString() },
                        },
                    }),
                },
            },
            reason: "HTTP 429",
        },
    ] as const) {
        const data = new Map<string, unknown>();
        const app = await openServer(data);
        try {
            await save(app, (config) => {
                config.patterns = { ...config.patterns, "openai/*": [`${go}#high`] };
            });
            app.sessions.s = { agent: "otherFree", model: parseRef(sol) };
            const source = requireRequest(await app.prompt("s", "otherFree"));
            const event = await app.failEvent(source, { retry: true, delay: 500 }, entry.error);
            assert.deepEqual(event.decision, { retry: true, delay: 0 }, entry.label);
            assert.equal(format((await app.request("s")).model), `${go}#high`, entry.label);
            let status = await app.rpc.status({ sessionID: "s" });
            assert.equal(status.lastFailure?.reason, entry.reason, entry.label);
            assert((status.cooldowns["openai/gpt-6.2-sol"] ?? 0) > Date.now(), `${entry.label}: cooldown recorded`);
            const stored = structuredClone(data.get("route/s")) as { routes: Record<string, unknown>[] };
            assert.equal(
                Object.hasOwn(stored.routes[0], "billing"),
                false,
                `${entry.label}: no billing skip persisted`,
            );
            assert.doesNotMatch(JSON.stringify(status), /raw-secret/, `${entry.label}: sanitized status`);
            expireRoute(data);
            const recovered = requireRequest(await app.prompt("s", "otherFree"));
            assert.equal(format(recovered.model), sol, `${entry.label}: recovers after cooldown`);
            status = await app.rpc.status({ sessionID: "s" });
            assert.equal(status.selected, sol, entry.label);
            assert.deepEqual(status.cooldowns, {}, `${entry.label}: cooldown cleared`);
        } finally {
            await app.close();
        }
    }
});

test("all-exhausted billing termination is truthful, bounded, and clears on reset or manual choice", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        await save(app, (config) => {
            config.agents.otherFree = [sol, `${go}#high`];
        });
        app.sessions.parent = { agent: "general" };
        app.sessions.s = { agent: "otherFree", model: parseRef(sol), parentID: "parent" };
        const primary = requireRequest(await app.prompt("s", "otherFree"));
        const first = await app.failEvent(primary, { retry: true, delay: 500 }, creditError);
        assert.deepEqual(first.decision, { retry: true, delay: 0 });
        const backup = await app.request("s");
        assert.equal(format(backup.model), `${go}#high`);
        const billing = { ...creditError, message: "raw-secret-go" };
        const exhausted = await app.failEvent(backup, { retry: true, delay: 500 }, billing);
        assert.deepEqual(exhausted.decision, { retry: false });
        // Repeated terminal retries cannot loop, switch, or consume cooldowns.
        for (let i = 0; i < 3; i++) {
            const replay = await app.failEvent(backup, { retry: true, delay: 500 }, billing);
            assert.deepEqual(replay.decision, { retry: false });
            assert.equal(format((await app.request("s")).model), `${go}#high`);
        }
        let status = await app.rpc.status({ sessionID: "s" });
        assert.deepEqual(status.cooldowns, {});
        assert.deepEqual(status.attempted, [sol, go]);
        assert.equal(status.lastFailure?.reason, "Insufficient credits");
        assert.equal(app.messages.length, 0);
        await app.emit("session.execution.failed", { sessionID: "s", error: billing });
        const sessionMessages = app.messages.filter((message) => message.sessionID === "s");
        const parentMessages = app.messages.filter((message) => message.sessionID === "parent");
        assert.equal(sessionMessages.length, 1);
        assert.equal(parentMessages.length, 1);
        assert.match(sessionMessages[0].description ?? "", /Fallback exhausted for otherFree: Insufficient credits/);
        assert.match(parentMessages[0].description ?? "", /Child session s .*fallback exhausted/);
        assert.doesNotMatch(JSON.stringify(app.messages), /raw-secret|private-account/);
        // Replaying the terminal event cannot duplicate the exhaustion notice.
        await app.emit("session.execution.failed", { sessionID: "s", error: billing });
        assert.equal(app.messages.filter((message) => message.sessionID === "s").length, 1);
        assert.equal(app.messages.filter((message) => message.sessionID === "parent").length, 1);
        // A new prompt stays blocked instead of silently retrying exhausted
        // billing accounts, and reports the billing skip truthfully.
        await assert.rejects(app.prompt("s", "otherFree"), /billing or account issue/);
        assert.equal(format((await app.request("s")).model), `${go}#high`);
        const blocked = app.messages.filter((message) => message.sessionID === "s");
        assert.equal(blocked.length, 2);
        assert.match(
            blocked[1].description ?? "",
            /Fallback blocked this request for otherFree: All eligible models are blocked by a billing or account issue/,
        );
        assert.doesNotMatch(JSON.stringify(blocked), /raw-secret|private-account/);
        await app.emit("session.execution.failed", { sessionID: "s", error: billing });
        assert.equal(app.messages.filter((message) => message.sessionID === "s").length, 2);

        // Explicit reset restores the preferred model after recovery.
        const reset = await app.rpc.reset({ sessionID: "s" });
        assert(!("error" in reset));
        assert.equal(reset.selected, sol);
        assert.deepEqual(reset.cooldowns, {});
        assert.equal(reset.lastFailure, undefined);
        assert.equal(format(requireRequest(await app.prompt("s", "otherFree")).model), sol);

        // A manual selection is an intentional user choice and clears the skip.
        const manual = await app.failEvent(
            requireRequest(await app.request("s")),
            { retry: true, delay: 500 },
            creditError,
        );
        assert.deepEqual(manual.decision, { retry: true, delay: 0 });
        assert.equal(format((await app.request("s")).model), `${go}#high`);
        await app.pin("s", parseRef(sol));
        const pinned = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(pinned.model), sol);
        status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, sol);
        assert.equal(status.lastFailure, undefined);
    } finally {
        await app.close();
    }
});

test("billing skips coexist with transient cooldown recovery", async () => {
    const data = new Map<string, unknown>();
    const app = await openServer(data);
    try {
        const free = paths.general[1];
        await save(app, (config) => {
            config.agents.otherFree = [free, sol, `${go}#high`];
        });
        app.sessions.s = { agent: "otherFree", model: parseRef(free) };
        const source = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(source.model), free);
        assert.equal(await app.fail(source, undefined, { status: 429, type: "provider.rate-limit" }), true);
        const openai = await app.request("s");
        assert.equal(format(openai.model), sol);
        let status = await app.rpc.status({ sessionID: "s" });
        assert(status.cooldowns["opencode/deepseek-v4.1-flash-free"]! > Date.now());
        assert.equal(status.cooldowns["openai/gpt-6.2-sol"], undefined);
        assert.equal(
            await app
                .failEvent(
                    openai,
                    { retry: true, delay: 500 },
                    {
                        ...creditError,
                    },
                )
                .then((event) => event.decision.retry),
            true,
        );
        const goRequest = await app.request("s");
        assert.equal(format(goRequest.model), `${go}#high`);
        status = await app.rpc.status({ sessionID: "s" });
        assert(status.cooldowns["opencode/deepseek-v4.1-flash-free"]! > Date.now());
        assert.equal(status.cooldowns["openai/gpt-6.2-sol"], undefined);
        assert.equal(status.cooldowns[go], undefined);
        // Expire only timed cooldowns; the OpenAI billing skip must remain.
        expireRoute(data);
        const exhausted = await app.failEvent(
            goRequest,
            { retry: true, delay: 500 },
            { status: 503, type: "provider.internal" },
        );
        assert.deepEqual(exhausted.decision, { retry: false });
        status = await app.rpc.status({ sessionID: "s" });
        assert.deepEqual(status.cooldowns, { [go]: status.lastFailure!.at + 600000 });
        assert.equal(Object.hasOwn(status.cooldowns, "openai/gpt-6.2-sol"), false);
        // Expire timed cooldowns again. Billing skip persists, while transient
        // cooldown recovery returns to the healthy preferred model.
        expireRoute(data);
        const recovered = requireRequest(await app.prompt("s", "otherFree"));
        assert.equal(format(recovered.model), free);
        status = await app.rpc.status({ sessionID: "s" });
        assert.equal(status.selected, free);
        assert.equal(status.preferred, null);
        assert.deepEqual(status.cooldowns, {});
        assert.equal(format((await app.request("s")).model), free);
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
