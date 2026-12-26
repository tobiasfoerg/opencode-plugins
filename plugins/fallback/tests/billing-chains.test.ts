import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { billingReason, classifyBilling, unsafeRetry } from "../src/lib/billing.ts";
import {
    available,
    billingExhaustion,
    billingSkipped,
    catalog,
    cleanAttempted,
    cleanBilling,
    failureReason,
    fallback,
    format,
    key,
    parseRef,
    recover,
    temporary,
} from "../src/lib/chains.ts";

const statuses = [0, 200, 400, 401, 402, 403, 404, 429, 500, 503] as const;
const types = [
    "",
    "provider.unknown",
    "provider.quota",
    "provider.rate-limit",
    "provider.content-filter",
    "provider.auth",
    "provider.budget-limit",
    "provider.model-budget-limit",
    "provider.chatgpt-limit",
    "provider.chatgpt-workspace-limit",
    "provider.free-limit",
    "provider.go-limit",
    "provider.internal",
] as const;
const messages = [
    "",
    "plain failure",
    "Insufficient credits",
    "Insufficient credits: private details",
    "insufficient_quota",
    "billing hard limit reached",
    "authentication failed",
    "request cancelled",
    "quota exceeded",
] as const;
// OpenCode 2.6.7 replaces provider text with fixed wording for these types
// while retaining the raw provider response body alongside it.
const fixedMessages: Record<string, string> = {
    "provider.budget-limit": "Workspace usage limit reached. Model use is paused until the limit resets.",
    "provider.model-budget-limit": "You've reached the spend limit for this model. Switch models to keep going.",
    "provider.chatgpt-limit": "ChatGPT usage limit reached. Check ChatGPT Settings → Usage for details.",
    "provider.chatgpt-workspace-limit":
        "You've reached the usage limit your ChatGPT workspace admin set for you. Ask them to raise it in the OpenAI Admin Console.",
    "provider.free-limit":
        "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
    "provider.go-limit":
        "OpenCode Go 5 hour usage limit reached. Switch to a free model, or turn on Extra Usage on the Go page in OpenCode Console.",
};
const OPENAI_CREDIT_BODY = JSON.stringify({
    type: "error",
    error: {
        type: "insufficient_quota",
        code: "insufficient_quota",
        message: "Insufficient credits raw-secret-credits",
    },
});
const ACCOUNT_BILLING_BODY = JSON.stringify({
    error: {
        type: "billing_account_exhausted",
        code: "billing_account_exhausted",
        message: "Billing account exhausted raw-secret-account",
    },
});
const BUDGET_CONFLICT_BODY = JSON.stringify({
    type: "error",
    error: {
        code: "insufficient_quota",
        type: "insufficient_quota",
        message: "Insufficient credits raw-secret-budget",
        details: [
            {
                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                reason: "BudgetLimitError",
                metadata: { coverage: "all", resetsAt: "2026-11-01T00:00:00.000Z" },
            },
        ],
    },
    metadata: { coverage: "all", resetsAt: "2026-11-01T00:00:00.000Z" },
});
const bodySignals = ["none", "openai-credits", "account-billing", "budget-conflict"] as const;
type BodySignal = (typeof bodySignals)[number];
function bodyFor(signal: BodySignal) {
    if (signal === "none") return undefined;
    if (signal === "openai-credits") return OPENAI_CREDIT_BODY;
    if (signal === "account-billing") return ACCOUNT_BILLING_BODY;
    return BUDGET_CONFLICT_BODY;
}

const failureGen = gen
    .record({
        status: gen.constantFrom(...statuses),
        type: gen.constantFrom(...types),
        message: gen.constantFrom(...messages),
        body: gen.constantFrom(...bodySignals),
    })
    .map((input) => {
        const body = bodyFor(input.body);
        return {
            status: input.status,
            type: input.type,
            message: fixedMessages[input.type] ?? input.message,
            ...(body === undefined ? {} : { response: { body } }),
        };
    });

const pinnedAccount = {
    status: 402,
    type: "provider.unknown",
    message: "Billing account exhausted raw-secret-account",
    response: { body: ACCOUNT_BILLING_BODY },
} as const;
const pinnedCredits = {
    status: 402,
    type: "provider.quota",
    message: "Credit limit exceeded. raw-secret-credits",
    response: { body: OPENAI_CREDIT_BODY },
} as const;
const pinnedBudgetConflict = {
    status: 429,
    type: "provider.budget-limit",
    message: fixedMessages["provider.budget-limit"],
    response: { body: BUDGET_CONFLICT_BODY },
} as const;
const pinnedTransientConflict = {
    status: 429,
    type: "provider.rate-limit",
    message: "Rate limit reached raw-secret-transient",
    response: { body: OPENAI_CREDIT_BODY },
} as const;
const pinnedAuthVeto = {
    status: 401,
    type: "provider.auth",
    message: "Incorrect API key provided: raw-secret-account",
    response: {
        body: JSON.stringify({
            error: {
                type: "authentication_error",
                code: "invalid_api_key",
                message: "Incorrect API key provided: raw-secret-account",
            },
        }),
    },
} as const;
const pinnedBare402 = { status: 402, type: "provider.unknown", message: "" } as const;
const pinnedQuotaAlone = { status: 429, type: "provider.quota", message: "quota" } as const;

test("pinned realistic failures separate hard billing, resettable budgets and vetoes", () => {
    assert.equal(classifyBilling(pinnedAccount), "account", "account-classified");
    assert.equal(unsafeRetry(pinnedAccount), false, "account-billing-is-not-vetoed");
    assert.equal(failureReason(pinnedAccount), "Provider account unavailable", "account-reason");
    assert.equal(temporary(pinnedAccount), false, "account-not-temporary");

    assert.equal(classifyBilling(pinnedCredits), "credits", "credits-classified");
    assert.equal(unsafeRetry(pinnedCredits), false, "structured-credits-not-vetoed");
    assert.equal(failureReason(pinnedCredits), "Insufficient credits", "credits-reason");
    assert.equal(temporary(pinnedCredits), false, "credits-not-temporary");

    // Explicit resettable budget metadata beats conflicting credit codes.
    assert.equal(classifyBilling(pinnedBudgetConflict), undefined, "budget-conflict-not-billing");
    assert.equal(unsafeRetry(pinnedBudgetConflict), false, "budget-conflict-not-unsafe");
    assert.equal(failureReason(pinnedBudgetConflict), "Workspace usage limit", "budget-conflict-reason");
    assert.equal(temporary(pinnedBudgetConflict), true, "budget-conflict-remains-temporary");

    assert.equal(classifyBilling(pinnedTransientConflict), undefined, "transient-conflict-not-billing");
    assert.equal(unsafeRetry(pinnedTransientConflict), false, "transient-conflict-not-unsafe");
    assert.equal(failureReason(pinnedTransientConflict), "HTTP 429", "transient-conflict-reason");
    assert.equal(temporary(pinnedTransientConflict), true, "transient-conflict-remains-temporary");

    for (const [label, error] of [
        ["auth", pinnedAuthVeto],
        ["bare 402", pinnedBare402],
        ["quota alone", pinnedQuotaAlone],
    ] as const) {
        assert.equal(classifyBilling(error), undefined, `${label}-is-not-billing`);
        assert.equal(unsafeRetry(error), true, `${label}-is-unsafe`);
        assert.equal(billingExhaustion(error), false, `${label}-is-not-exhausted`);
        assert.equal(temporary(error), false, `${label}-is-not-temporary`);
    }
    assert(
        !JSON.stringify([classifyBilling(pinnedBudgetConflict), failureReason(pinnedBudgetConflict)]).includes(
            "raw-secret",
        ),
    );
});

propTest(
    "billing exhaustion is positive and vetoes never also classify as billing",
    property(failureGen, (error) => {
        const kind = classifyBilling(error);
        const stop = unsafeRetry(error);
        const deep = structuredClone(error);
        const exhausted = billingExhaustion(error);
        assert.equal(exhausted, kind !== undefined, "billing-exhaustion-matches-classifier");
        assert(!(kind && stop), "classified-and-unsafe-are-disjoint");
        assert.deepEqual(error, deep, "classifier-does-not-mutate-input");
        if (kind) {
            assert.equal(temporary(error), false, "billing-is-not-temporary");
            assert.equal(failureReason(error), billingReason(kind), "billing-reason-matches-classifier");
        }
        if (stop) assert.equal(temporary(error), false, "unsafe-is-not-temporary");
        assert(
            !JSON.stringify([kind, failureReason(error)]).includes("raw-secret"),
            "billing-labels-never-leak-provider-text",
        );
    })
        .example([pinnedAccount])
        .example([pinnedCredits])
        .example([pinnedBudgetConflict])
        .example([pinnedTransientConflict])
        .example([pinnedAuthVeto])
        .example([pinnedBare402])
        .example([pinnedQuotaAlone]),
);

const refGen = gen.constantFrom("a/one", "a/one#high", "a/two#low", "b/two", "c/three#high", "bad", "");
const billingGen = gen.option(
    gen.record({
        providers: gen.array(gen.constantFrom("a", "b", "c", ""), { maxLength: 3 }),
        models: gen.array(refGen, { maxLength: 3 }),
    }),
);

propTest(
    "cleanBilling canonicalizes every kept model and remains idempotent",
    property(billingGen, (input) => {
        const cleaned = cleanBilling(input);
        if (!cleaned) return;
        assert.deepEqual(cleanBilling(cleaned), cleaned, "clean-billing-idempotent");
        const providers = [...cleaned.providers].sort();
        assert.deepEqual(cleaned.providers, providers, "providers-sorted");
        assert.equal(new Set(cleaned.providers).size, cleaned.providers.length, "providers-unique");
        const models = [...cleaned.models].sort();
        assert.deepEqual(cleaned.models, models, "models-sorted");
        assert.equal(new Set(cleaned.models).size, cleaned.models.length, "models-unique");
        for (const model of cleaned.models) {
            const ref = parseRef(model);
            assert.equal(key(ref), model, "models-canonical");
            assert(billingSkipped(ref, { providers: [], models: cleaned.models }), "kept-model-is-skipped");
        }
    }),
);

const chainRefGen = gen.constantFrom("a/one#high", "a/two", "b/two#low", "c/three", "missing/model");
const validRefGen = gen.constantFrom("a/one#high", "a/two", "b/two#low", "c/three", "missing/model");
const models = catalog([
    { providerID: "a", id: "one", variants: ["high", "low"] },
    { providerID: "a", id: "two", variants: [] },
    { providerID: "b", id: "two", variants: ["low"] },
    { providerID: "c", id: "three", variants: [] },
]);
const fallbackErrorGen = gen
    .record({
        status: gen.constantFrom(...statuses),
        type: gen.constantFrom(...types),
        message: gen.constantFrom(...messages),
        retryAfterMs: gen.constantFrom(0, 500, 9000, 90000000),
        body: gen.constantFrom(...bodySignals),
    })
    .map((input) => {
        const body = bodyFor(input.body);
        return {
            status: input.status,
            type: input.type,
            message: fixedMessages[input.type] ?? input.message,
            retryAfterMs: input.retryAfterMs,
            ...(body === undefined ? {} : { response: { body } }),
        };
    });

propTest(
    "fallback preserves pricing skips, cooldown separation and eligible targets in chain order",
    property(
        gen.array(validRefGen, { minLength: 1, maxLength: 5 }),
        gen.array(gen.constantFrom("none", "active", "expired"), { minLength: 1, maxLength: 5 }),
        validRefGen,
        gen.option(refGen),
        gen.array(refGen, { maxLength: 4 }),
        gen.option(billingGen),
        gen.record({ now: gen.int({ min: 0, max: 1000 }), seconds: gen.int({ min: 1, max: 60 }) }),
        fallbackErrorGen,
        (chain, failedModes, current, attempted, extraAttempted, nestedBilling, timing, error, cx) => {
            const billing = nestedBilling ?? undefined;
            const modes = chain.map((_, index) => failedModes[index % failedModes.length]);
            if (!modes.includes("none")) modes[modes.length - 1] = "none";
            const prevFailed: Record<string, number> = {};
            chain.forEach((entry, index) => {
                const mode = modes[index];
                if (mode === "active") prevFailed[key(parseRef(entry))] = timing.now + 100;
                else if (mode === "expired") prevFailed[key(parseRef(entry))] = timing.now - 50;
            });
            const priorAttempted = [...(attempted ? [attempted] : []), ...extraAttempted];
            const previous = {
                failed: prevFailed,
                ...(priorAttempted.length ? { attempted: priorAttempted } : {}),
                ...(billing ? { billing } : {}),
            };
            const currentRef = parseRef(current);
            const result = fallback(chain, models, currentRef, previous, timing.now, timing.seconds, error);
            const cleanedPrev = cleanBilling(billing);
            if (unsafeRetry(error)) {
                assert.equal(result.target, undefined, "unsafe-target-none");
                assert.deepEqual(result.failed, prevFailed, "unsafe-no-new-cooldown");
                assert.deepEqual(result.attempted, cleanAttempted(previous.attempted), "unsafe-no-new-attempt");
                assert.equal(result.workspace, false, "unsafe-not-workspace");
                assert.deepEqual(result.billing, cleanedPrev, "unsafe-keeps-existing-billing");
                cx.collect("fallback-unsafe-veto");
                return;
            }
            const exhausted = billingExhaustion(error);
            const budgetBody = Boolean(error.response?.body?.includes("BudgetLimitError"));
            const expectedWorkspace = !exhausted && (error.type === "provider.budget-limit" || budgetBody);
            const expectedDelay = budgetBody ? 86_400_000 : Math.min(error.retryAfterMs, 86_400_000);
            const expectedUntil = timing.now + Math.max(timing.seconds * 1000, expectedDelay);

            const expectedAttempted = new Set(cleanAttempted(previous.attempted));
            expectedAttempted.add(key(currentRef));
            assert.deepEqual(result.attempted, [...expectedAttempted], "fallback-attempted-preserved");
            assert(result.attempted.length <= 32, "fallback-attempt-bounded");
            assert.equal(result.workspace, expectedWorkspace, "workspace-limit-is-not-billing");

            const expectedBillingProviders = new Set([
                ...(cleanedPrev?.providers ?? []),
                ...(exhausted ? [currentRef.providerID] : []),
            ]);
            const expectedBillingModels = new Set([
                ...(cleanedPrev?.models ?? []),
                ...(exhausted ? [key(currentRef)] : []),
            ]);
            const expectedTarget = chain.map(parseRef).find((ref) => {
                const refKey = key(ref);
                if (prevFailed[refKey]) return false;
                if (expectedAttempted.has(refKey)) return false;
                if (!exhausted && expectedWorkspace && ref.providerID === currentRef.providerID) return false;
                if (expectedBillingProviders.has(ref.providerID)) return false;
                if (expectedBillingModels.has(refKey)) return false;
                return available(models, ref);
            });
            assert.equal(
                result.target,
                expectedTarget ? format(expectedTarget) : undefined,
                "fallback-target-chain-order",
            );
            cx.collect(result.target ? "fallback-target" : "fallback-no-target");

            const target = result.target ? parseRef(result.target) : undefined;
            if (target) {
                assert(available(models, target), "fallback-target-available");
                assert(!billingSkipped(target, result.billing), "fallback-target-not-billing-skipped");
                assert(!result.attempted.includes(key(target)), "fallback-target-not-attempted");
                assert(!result.failed[key(target)], "fallback-target-not-failed");
                assert(
                    chain.some((entry) => format(parseRef(entry)) === result.target),
                    "fallback-target-in-chain",
                );
            }
            if (exhausted) {
                assert(result.billing, "fallback-billing-recorded");
                assert(result.billing.providers.includes(currentRef.providerID), "fallback-provider-skipped");
                assert(result.billing.models.includes(key(currentRef)), "fallback-model-skipped");
                assert.equal(
                    result.failed[key(currentRef)],
                    prevFailed[key(currentRef)],
                    "billing-keeps-no-new-cooldown",
                );
                assert(!target || format(target) !== format(currentRef), "billing-does-not-retry-current");
            } else {
                assert.equal(result.failed[key(currentRef)], expectedUntil, "non-billing-records-cooldown");
                if (result.workspace) {
                    for (const entry of chain) {
                        const ref = parseRef(entry);
                        if (ref.providerID !== currentRef.providerID) continue;
                        assert(result.failed[key(ref)] >= expectedUntil, "workspace-cools-provider-entries");
                    }
                }
            }
            if (expectedBillingProviders.size || expectedBillingModels.size) {
                assert(result.billing, "fallback-keeps-billing");
                assert.deepEqual(
                    new Set(result.billing.providers),
                    expectedBillingProviders,
                    "billing-providers-cumulative",
                );
                assert.deepEqual(new Set(result.billing.models), expectedBillingModels, "billing-models-cumulative");
                assert.deepEqual(
                    result.billing.providers,
                    [...result.billing.providers].sort(),
                    "billing-providers-sorted",
                );
                assert.deepEqual(result.billing.models, [...result.billing.models].sort(), "billing-models-sorted");
            } else {
                assert.equal(result.billing, undefined, "fallback-no-spurious-billing");
            }
        },
    )
        .cover("fallback-target", 10)
        .cover("fallback-unsafe-veto", 10)
        .example([
            ["a/one#high", "b/two#low", "missing/model"],
            ["active", "none", "none"],
            "a/one#high",
            null,
            [],
            null,
            { now: 500, seconds: 10 },
            { ...pinnedBudgetConflict, retryAfterMs: 0 },
        ])
        .example([
            ["a/one#high", "b/two#low"],
            ["none", "none"],
            "a/one#high",
            null,
            [],
            null,
            { now: 500, seconds: 10 },
            { ...pinnedBare402, retryAfterMs: 0 },
        ]),
);

propTest(
    "recover only chooses an available, non-cooling, non-billing-skipped candidate",
    property(
        gen.array(chainRefGen, { minLength: 1, maxLength: 5 }),
        gen.option(chainRefGen),
        gen.option(billingGen),
        gen.record({
            failedFirst: gen.constantFrom(0, 100, 1000),
            failedRest: gen.constantFrom(0, 100, 1000),
            now: gen.constantFrom(0, 500, 1000),
        }),
        (chain, preferred, nestedBilling, timing) => {
            const billing = nestedBilling ?? undefined;
            const failed: Record<string, number> = {};
            chain.forEach((entry, index) => {
                failed[key(parseRef(entry))] = index === 0 ? timing.failedFirst : timing.failedRest;
            });
            const order = [...new Set([preferred ?? chain[0], ...chain])];
            const route = { preferred: preferred ?? chain[0], failed, ...(billing ? { billing } : {}) };
            const picked = recover(chain, models, route, timing.now);
            const cleaned = cleanBilling(billing);
            const viable = order.map(parseRef).filter((ref) => {
                const failing = failed[key(ref)] > timing.now;
                const skipped = billingSkipped(ref, cleaned);
                return !failing && !skipped && available(models, ref);
            });
            assert.equal(
                picked ? format(picked) : undefined,
                viable[0] ? format(viable[0]) : undefined,
                "recover-picks-first-viable",
            );
        },
    ),
);
