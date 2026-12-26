import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { billingReason, classifyBilling, unsafeRetry } from "../src/lib/billing.ts";

function openAI(type: string, code?: string, status = 429, message = "provider details") {
    return {
        status,
        response: {
            body: JSON.stringify({
                error: { message, type, param: null, ...(code === undefined ? {} : { code }) },
            }),
        },
    };
}

test("structured HTTP statuses separate billing, account and transient failures", () => {
    for (const status of [401, 402, 403, 451]) {
        for (const input of [{ status }, { http: { status } }, { response: { statusCode: String(status) } }]) {
            assert.equal(classifyBilling(input), undefined);
            assert.equal(unsafeRetry(input), true);
        }
    }
    for (const status of [200, 400, 404, 408, 413, 418, 422, 429, 451, 500, 503, 529]) {
        assert.equal(classifyBilling({ status }), undefined, String(status));
    }
    assert.equal(classifyBilling({ status: 402, code: "billing_account_exhausted" }), "account");
    assert.equal(classifyBilling({ status: 402, message: "Insufficient credits" }), "credits");
});

test("refusals override credit codes and ambiguous payments cannot authorize retry", () => {
    for (const other of [
        { status: 401 },
        { status: 403 },
        { type: "provider.auth" },
        { code: "permission_denied" },
        { code: 401 },
        { code: "403" },
        { status: "PERMISSION_DENIED" },
        { status: "CANCELLED" },
        { code: "token_expired" },
        { promptFeedback: { blockReason: "SAFETY" } },
        { metadata: { raw: JSON.stringify({ error: { code: "content_filter" } }) } },
        { message: "cancelled" },
        { message: "Content filter" },
        { finish_reason: "content_filter" },
        { details: [{ reason: "SAFETY" }] },
        { metadata: { message: "Policy violation" } },
        { name: "AbortError" },
    ]) {
        const error = { status: 429, code: "insufficient_quota", response: { body: JSON.stringify({ error: other }) } };
        assert.equal(classifyBilling(error), undefined, JSON.stringify(other));
        assert.equal(unsafeRetry(error), true, JSON.stringify(other));
    }
    for (const error of [
        { status: 402, retryAfterMs: 1000 },
        { type: "provider.quota" },
        { code: "payment_required" },
        { message: "Not out of credits" },
        { code: "billing_error" },
        { code: "billing_not_active" },
        { status: 429, response: { body: '{"error":{"code":402}}' } },
        { type: "account_suspended" },
        { code: "unknown.insufficient_quota" },
    ]) {
        assert.equal(classifyBilling(error), undefined);
        assert.equal(unsafeRetry(error), true, JSON.stringify(error));
    }
    for (const extra of [
        { type: "provider.budget-limit" },
        { retryAfterMs: 100 },
        { metadata: { resetsAt: "tomorrow" } },
        { resets_at: 1900000000 },
        { resetAt: 1900000000 },
        { resets_in_seconds: 900 },
        { retry_after: 60 },
        { message: "Rate limit exceeded" },
    ]) {
        const error = { status: 429, code: "insufficient_quota", ...extra };
        assert.equal(classifyBilling(error), undefined);
        assert.equal(unsafeRetry(error), false);
    }
});

test("typed quota and authentication alone are never hard billing", () => {
    assert.equal(classifyBilling({ type: "provider.quota", status: 429, message: "quota" }), undefined);
    assert.equal(classifyBilling({ type: "provider.auth", status: 401, message: "auth" }), undefined);
    assert.equal(classifyBilling({ type: "provider.rate-limit", status: 429 }), undefined);
    assert.equal(classifyBilling({ type: "provider.unknown", status: 503 }), undefined);
    assert.equal(classifyBilling({ type: "provider.internal", status: 429 }), undefined);
    assert.equal(classifyBilling({ type: "provider.invalid-output", status: 400 }), undefined);

    // Resettable usage limits keep their existing temporary/cooldown handling.
    for (const type of [
        "provider.budget-limit",
        "provider.model-budget-limit",
        "provider.chatgpt-limit",
        "provider.chatgpt-workspace-limit",
        "provider.free-limit",
        "provider.go-limit",
    ]) {
        assert.equal(classifyBilling({ type, status: 403 }), undefined, type);
        assert.equal(classifyBilling({ type, status: 402 }), undefined, type);
    }
    assert.equal(classifyBilling({ type: "provider.model-budget-limit", status: 200 }), undefined);

    // Typed AIError shapes from the SDK, including nested causes.
    const typed = (tag: string, status?: number, body?: string) => ({
        _tag: tag,
        name: `AI.Error.${tag}`,
        message: "typed provider failure",
        ...(status === undefined ? {} : { http: { status, headers: {} } }),
        ...(body === undefined ? {} : { body }),
    });
    assert.equal(classifyBilling(typed("QuotaExceeded", 429)), undefined);
    assert.equal(
        classifyBilling(typed("QuotaExceeded", 429, JSON.stringify({ error: { code: "insufficient_quota" } }))),
        "credits",
    );
    assert.equal(classifyBilling(typed("Authentication", 401)), undefined);
    assert.equal(classifyBilling(typed("RateLimit", 429)), undefined);
    assert.equal(classifyBilling(typed("ContentFilter", 402)), undefined);
    assert.equal(classifyBilling({ cause: typed("QuotaExceeded", 429) }), undefined);
    assert.equal(
        classifyBilling(typed("RateLimit", 429, JSON.stringify({ error: { type: "rate_limit_exceeded" } }))),
        undefined,
    );
});

test("OpenAI-style insufficient_quota is hard while rate_limit_exceeded stays transient", () => {
    assert.equal(classifyBilling(openAI("insufficient_quota", "insufficient_quota")), "credits");
    assert.equal(classifyBilling(openAI("insufficient_quota")), "credits");
    assert.equal(classifyBilling(openAI("billing_hard_limit_reached", "billing_hard_limit_reached")), "credits");
    assert.equal(classifyBilling(openAI("rate_limit_exceeded", "rate_limit_exceeded")), undefined);
    assert.equal(classifyBilling(openAI("rate_limit_exceeded")), undefined);
    assert.equal(classifyBilling(openAI("requests", "rate_limit_exceeded")), undefined);
    assert.equal(classifyBilling({ status: 429, code: "insufficient_quota" }), "credits");
    assert.equal(classifyBilling({ status: 402, type: "insufficient_quota" }), "credits");

    // Explicit transient metadata overrides a generic typed quota response.
    assert.equal(
        classifyBilling({ ...openAI("rate_limit_exceeded", "rate_limit_exceeded"), type: "provider.quota" }),
        undefined,
    );
    assert.equal(
        classifyBilling({ ...openAI("insufficient_quota", "insufficient_quota"), type: "provider.rate-limit" }),
        undefined,
    );
});

test("nested provider envelopes, causes and error arrays classify from structured codes", () => {
    const body = (value: unknown) => ({ response: { body: JSON.stringify(value) } });
    assert.equal(classifyBilling(body({ error: { innererror: { code: "insufficient_quota" } } })), "credits");
    assert.equal(
        classifyBilling({
            status: 429,
            response: { body: JSON.stringify([{ error: { code: "insufficient_quota" } }]) },
        }),
        "credits",
    );
    assert.equal(
        classifyBilling(body({ error: { details: [{ reason: "insufficient_quota" }], code: 400 } })),
        "credits",
    );
    assert.equal(
        classifyBilling({
            status: 402,
            response: {
                body: JSON.stringify({
                    error: {
                        details: [{ reason: "BudgetLimitError", metadata: { resetsAt: "2026-12-25T00:00:00Z" } }],
                    },
                }),
            },
        }),
        undefined,
    );
    assert.equal(classifyBilling({ error: { error: { error: { code: "insufficient_quota" } } } }), "credits");
    assert.equal(
        classifyBilling(Object.assign(new Error("wrapper"), { cause: { response: { status: 402 } } })),
        undefined,
    );
    assert.equal(
        classifyBilling(
            Object.assign(new Error("wrapper"), {
                cause: { cause: body({ error: { type: "authentication_error", code: "invalid_api_key" } }) },
            }),
        ),
        undefined,
    );
    assert.equal(classifyBilling({ status: 400, error: { error_type: "insufficient_quota" } }), "credits");
});

test("content-filter signals always win over billing statuses and codes", () => {
    for (const status of [200, 401, 402, 403, 429, 503]) {
        assert.equal(
            classifyBilling({
                status,
                type: "provider.content-filter",
                message: "filtered",
                response: {
                    body: JSON.stringify({ error: { code: "insufficient_quota", type: "insufficient_quota" } }),
                },
            }),
            undefined,
            String(status),
        );
        assert.equal(
            classifyBilling({
                status,
                response: {
                    body: JSON.stringify({ error: { type: "content_filter", code: "content_policy_violation" } }),
                },
            }),
            undefined,
            String(status),
        );
    }
    assert.equal(classifyBilling({ status: 402, _tag: "AI.Error.ContentFilter" }), undefined);
    assert.equal(
        classifyBilling({
            status: 429,
            response: { body: JSON.stringify({ error: { code: "responsibleaipolicyviolation" } }) },
        }),
        undefined,
    );
});

test("classifier handles structured errors and explicit billing phrases without leaking provider text", () => {
    const secret = "sk-live-secret-account@example.test";
    const error: Record<string, unknown> = {
        status: 429,
        type: "provider.quota",
        message: `quota failed for ${secret}`,
        response: {
            body: JSON.stringify({
                error: {
                    message: `Insufficient quota for ${secret}`,
                    type: "insufficient_quota",
                    code: "insufficient_quota",
                },
            }),
        },
    };
    Object.defineProperty(error, "message", {
        enumerable: true,
        get() {
            throw new Error("The classifier must not read provider messages");
        },
    });
    const before = structuredClone(error.response);
    const kind = classifyBilling(error);
    assert.equal(kind, "credits");
    assert.equal(JSON.stringify(kind), '"credits"');
    assert(!JSON.stringify(kind).includes(secret));
    assert.equal(billingReason(kind), "Insufficient credits");
    assert(!billingReason(kind).includes(secret));
    assert.equal(billingReason("account"), "Provider account unavailable");
    assert(!billingReason("account").includes(secret));
    assert.deepEqual(error.response, before);
    assert.equal(classifyBilling(error), kind);

    // Arbitrary prose containing a billing phrase is not enough.
    assert.equal(
        classifyBilling({
            status: 429,
            type: "provider.unknown",
            message: `Insufficient credits for ${secret}`,
            response: { body: JSON.stringify({ error: { message: `unknown ${secret}` } }) },
        }),
        undefined,
    );
    // Unrecognized provider prose stays unknown.
    assert.equal(classifyBilling({ status: 429, message: `rate limited ${secret}` }), undefined);
});

test("unknown, malformed, oversized and cyclic inputs fail closed", () => {
    const unknown: unknown[] = [
        null,
        undefined,
        true,
        false,
        0,
        42,
        "",
        "insufficient_quota",
        "sk-secret insufficient_quota",
        [],
        [null, 42, "insufficient_quota"],
        {},
        { type: "provider.unknown", status: 503 },
        { type: "provider.unknown", status: 429 },
        { type: "provider.quota_exceeded", status: 429 },
        { status: 429, code: "unknown_code" },
        { status: 429, response: { body: "{not json" } },
        { status: 429, response: { body: "<html>insufficient_quota secret</html>" } },
        { status: 429, response: { body: "insufficient_quota" } },
        { status: 429, response: { body: JSON.stringify({ error: { code: "unknown" } }) } },
        { status: 429, response: { body: JSON.stringify({ error: { message: "insufficient_quota" } }) } },
        { status: 400, response: { body: "x".repeat(65536) } },
        {
            status: 429,
            response: {
                body: JSON.stringify({ error: { code: "insufficient_quota" }, padding: "x".repeat(70000) }),
            },
        },
    ];
    for (const input of unknown) assert.equal(classifyBilling(input), undefined);

    const cyclic: Record<string, unknown> = { status: 429 };
    cyclic.cause = cyclic;
    cyclic.error = cyclic;
    assert.equal(classifyBilling(cyclic), undefined);

    const cyclicCredits: Record<string, unknown> = {
        cause: null,
        response: { body: JSON.stringify({ error: { code: "insufficient_quota" } }) },
    };
    cyclicCredits.cause = cyclicCredits;
    assert.equal(classifyBilling(cyclicCredits), "credits");
});
