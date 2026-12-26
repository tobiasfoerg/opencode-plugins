// Classify hard provider billing/account failures from structured error metadata
// and explicit fixed billing phrases. Provider messages and bodies are never
// returned or persisted: callers only receive a fixed literal, so raw provider
// responses cannot leak into status, notices or reports through this classifier.

export type BillingKind = "credits" | "account";
export type BillingFailure = BillingKind;

type Signals = {
    veto: boolean;
    credits: boolean;
    account: boolean;
    quota: boolean;
    transient: boolean;
    resetLimit: boolean;
    paymentRequired: boolean;
    ambiguous: boolean;
    incomplete: boolean;
};

type State = { seen: WeakSet<object>; nodes: number };

const MAX_DEPTH = 8;
const MAX_NODES = 128;
const MAX_ARRAY = 32;
const MAX_BODY_LENGTH = 65536;
const MAX_CODE_LENGTH = 160;

// Canonical tokens have punctuation removed and are lower-case ASCII.
const CONTENT_FILTER = new Set([
    "providercontentfilter",
    "contentfilter",
    "contentmoderation",
    "contentpolicyviolation",
    "responsibleaipolicyviolation",
    "imagecontentpolicyviolation",
    "moderationblocked",
    "cyberpolicy",
    "refusal",
    "datainspectionfailed",
    "safety",
    "prohibitedcontent",
    "blocklist",
    "imagesafety",
    "contentblocked",
    "sensitivewordsdetected",
]);

// Explicit hard billing/credit exhaustion. Resettable usage caps and generic
// per-request throttles stay out so existing retry/cooldown policy keeps them.
const HARD_CREDIT = new Set([
    "insufficientquota",
    "insufficientcredits",
    "insufficientcredit",
    "insufficientbalance",
    "insufficientfunds",
    "creditlimitexceeded",
    "creditbalancetoolow",
    "creditsinsufficient",
    "creditsexhausted",
    "creditexhausted",
    "outofcredits",
    "nocredits",
    "billinghardlimitreached",
    "billinghardlimit",
    "providerbillingexhausted",
    "providerbillinghardlimit",
]);

const ACCOUNT = new Set(["billingaccountexhausted", "accountbillinglimitexceeded", "accountcreditsexhausted"]);

// Negative evidence takes precedence even if another field contains a genuine
// credit code. Never use an ambiguous refusal as permission to forward context.
const REFUSAL =
    /abort|cancel|authenticat|authori[sz]|providerauth|(?:^|[^a-z])auth(?:$|[^a-z])|api[-_ ]?key|invalid[-_ ]?(?:key|token|credential)|expired[-_ ]?token|sign[-_ ]?in|log[-_ ]?in|permission|forbidden|(?:access|request)[-_ ]?denied|(?:account|organization)[-_ ]?(?:disabled|deactivated|suspended|closed)|policy|moderation|safety|content[-_ ]?(?:filter|block)|refusal|refused|prohibited|context[-_ ]?(?:length|overflow)/i;
const BILLING_HINT = /billing|payment|credit|insufficient[-_ ]?(?:funds|balance|quota)|quota[-_ ]?exceeded/i;
const BLOCKED =
    /(?:token|credential|session)[-_ ]?(?:expired|revoked|invalid)|(?:expired|revoked)[-_ ]?(?:credential|session)|not[-_ ]?(?:permitted|allowed)|access[-_ ]?restricted|terms of use|sensitive content|content[-_ ]?moderat|blocked[-_ ]?(?:prompt|request)|rejected[-_ ]?prompt|billing[-_ ]?not[-_ ]?active/i;
const AUTH_FAILURE =
    /oauth|invalid[-_ ]?(?:grant|client|scope|signature)|(?:access|refresh|bearer|id)[-_ ]?token|credential|unauth|insufficient[-_ ]?scope|access[-_ ]?denied|login[-_ ]?required|connection is no longer valid/i;
const RESET_FIELDS = [
    "reset",
    "resetAt",
    "resetsAt",
    "reset_at",
    "resets_at",
    "resetInSeconds",
    "resetsInSeconds",
    "reset_in_seconds",
    "resets_in_seconds",
    "retryAfter",
    "retry_after",
    "retry_after_ms",
    "retryAfterSeconds",
    "retry_after_seconds",
    "retry-after",
    "x-ratelimit-reset",
];

const TRANSIENT = new Set([
    "providerratelimit",
    "ratelimitexceeded",
    "ratelimiterror",
    "ratelimit",
    "toomanyrequests",
    "throttlingexception",
    "throttlingerror",
    "throttling",
    "requestlimitexceeded",
    "tokenquotaexceeded",
    "slowdown",
]);

// Resettable usage limits are distinct from exhausted credit.
const RESET_LIMIT = new Set([
    "providerbudgetlimit",
    "providermodelbudgetlimit",
    "providerchatgptlimit",
    "providerchatgptworkspacelimit",
    "providerfreelimit",
    "providergolimit",
    "budgetlimiterror",
    "freeusagelimiterror",
    "freelimitgoactiveerror",
    "gousagelimiterror",
    "subscriptionsharingusagelimitexceeded",
    "subscriptionsharingworkplaceindividualusagelimitexceeded",
]);

function inspectText(value: unknown, signals: Signals) {
    if (typeof value !== "string") return;
    if (value.length > MAX_BODY_LENGTH) {
        signals.incomplete = true;
        return;
    }
    if (REFUSAL.test(value) || BLOCKED.test(value) || AUTH_FAILURE.test(value)) signals.veto = true;
    if (BILLING_HINT.test(value)) signals.ambiguous = true;
    if (/rate[-_ ]?limit|too many requests|retry after|resets? (?:at|in|on)|per (?:minute|hour|day)/i.test(value))
        signals.transient = true;
}

function addCode(value: unknown, signals: Signals) {
    if (typeof value !== "string") return;
    inspectText(value, signals);
    if (value.length > MAX_CODE_LENGTH) return;
    // Match whole codes only. An unknown namespace, suffix or quoted value
    // cannot turn into a recognized billing code by dropping punctuation.
    const token = value
        .trim()
        .toLowerCase()
        .replace(/^ai\.error\./, "")
        .replace(/[-._]/g, "");
    if (CONTENT_FILTER.has(token)) signals.veto = true;
    if (HARD_CREDIT.has(token)) signals.credits = true;
    if (ACCOUNT.has(token)) signals.account = true;
    if (TRANSIENT.has(token)) signals.transient = true;
    if (RESET_LIMIT.has(token)) signals.resetLimit = true;
    if (token === "providerquota" || token === "quotaexceeded" || token === "quotaexceedederror") signals.quota = true;
}

function addStatus(value: unknown, signals: Signals) {
    let status = NaN;
    if (typeof value === "number") status = value;
    else if (typeof value === "string" && /^\d{3}$/u.test(value)) status = Number(value);
    if (!Number.isInteger(status) || status < 100 || status > 599) return;
    if (status === 402) signals.paymentRequired = true;
    if (status === 401 || status === 403 || status === 451) signals.veto = true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function read(value: object, key: string): unknown {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

function inspectBody(text: string, signals: Signals, state: State, depth: number) {
    if (text.length > MAX_BODY_LENGTH) {
        signals.incomplete = true;
        return;
    }
    const trimmed = text.trim();
    if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) {
        inspectText(trimmed, signals);
        return;
    }
    try {
        // A gateway can wrap an upstream refusal in an unfamiliar envelope.
        // Scan decoded values for vetoes only. Only the explicit error paths
        // inspected below can establish positive evidence for billing.
        const parsed = JSON.parse(trimmed, (key, value: unknown) => {
            if (typeof value === "string" && (REFUSAL.test(value) || BLOCKED.test(value) || AUTH_FAILURE.test(value)))
                signals.veto = true;
            if (key === "status" || key === "statusCode" || key === "code") addStatus(value, signals);
            if (RESET_FIELDS.includes(key) && value != null) signals.transient = true;
            return value;
        });
        inspect(parsed, signals, state, depth + 1);
    } catch {
        signals.incomplete = true;
    }
}

function inspect(value: unknown, signals: Signals, state: State, depth: number) {
    if (value == null) return;
    if (depth > MAX_DEPTH || state.nodes >= MAX_NODES) {
        signals.incomplete = true;
        return;
    }
    if (typeof value === "string") {
        if (depth === 0) inspectBody(value, signals, state, depth);
        else inspectText(value, signals);
        return;
    }
    if (typeof value !== "object" || value === null) return;
    if (state.seen.has(value)) return;
    state.seen.add(value);
    state.nodes++;
    if (Array.isArray(value)) {
        if (value.length > MAX_ARRAY) signals.incomplete = true;
        const length = Math.min(value.length, MAX_ARRAY);
        for (let index = 0; index < length; index++) inspect(read(value, String(index)), signals, state, depth + 1);
        return;
    }

    const node = value as Record<string, unknown>;

    for (const field of [
        "message",
        "detail",
        "description",
        "error_description",
        "errorMessage",
        "finish_reason",
        "finishReason",
    ]) {
        inspectText(read(node, field), signals);
    }
    const retryAfter = read(node, "retryAfterMs");
    if (RESET_FIELDS.some((field) => read(node, field) != null) || (typeof retryAfter === "number" && retryAfter > 0))
        signals.transient = true;
    addStatus(read(node, "code"), signals);
    addStatus(read(node, "status"), signals);
    inspectText(read(node, "status"), signals);
    if (
        read(node, "blocked") === true ||
        read(node, "filtered") === true ||
        read(node, "cancelled") === true ||
        read(node, "canceled") === true ||
        read(node, "blockReason") ||
        read(node, "block_reason")
    )
        signals.veto = true;
    addStatus(read(node, "statusCode"), signals);
    addCode(read(node, "type"), signals);
    addCode(read(node, "code"), signals);
    addCode(read(node, "reason"), signals);
    addCode(read(node, "error_type"), signals);
    addCode(read(node, "errorType"), signals);
    addCode(read(node, "__type"), signals);
    addCode(read(node, "_tag"), signals);
    addCode(read(node, "name"), signals);

    for (const key of [
        "cause",
        "error",
        "exception",
        "innererror",
        "innerError",
        "errors",
        "details",
        "reason",
        "metadata",
        "promptFeedback",
        "prompt_feedback",
        "candidates",
        "choices",
        "safetyRatings",
        "headers",
    ]) {
        inspect(read(node, key), signals, state, depth + 1);
    }

    for (const field of ["body", "rawBody", "data", "response", "raw"]) {
        const body = read(node, field);
        if (typeof body === "string") inspectBody(body, signals, state, depth);
        else inspect(body, signals, state, depth + 1);
    }

    const http = read(node, "http");
    if (isRecord(http)) {
        addStatus(read(http, "status"), signals);
        const headers = read(http, "headers");
        if (isRecord(headers)) {
            addCode(read(headers, "x-amzn-errortype"), signals);
            if (RESET_FIELDS.some((field) => read(headers, field) != null)) signals.transient = true;
        }
    }
}

function decision(error: unknown): BillingKind | "stop" | undefined {
    const signals: Signals = {
        veto: false,
        credits: false,
        account: false,
        quota: false,
        transient: false,
        resetLimit: false,
        paymentRequired: false,
        ambiguous: false,
        incomplete: false,
    };
    inspect(error, signals, { seen: new WeakSet(), nodes: 0 }, 0);

    // Some providers lose their structured code and leave only a fixed billing
    // phrase in the bounded error message. Scan for recognized phrases only;
    // never return or persist the message itself.
    const message = isRecord(error) ? read(error, "message") : undefined;
    if (
        typeof message === "string" &&
        message.length <= MAX_CODE_LENGTH &&
        /^(?:insufficient credits|credit balance too low|out of credits|credits exhausted|billing hard limit reached)\.?$/i.test(
            message.trim(),
        )
    )
        signals.credits = true;

    if (signals.veto || signals.incomplete) return "stop";
    if (signals.resetLimit || signals.transient)
        return signals.paymentRequired && !signals.resetLimit ? "stop" : undefined;
    if (signals.credits) return "credits";
    if (signals.account) return "account";
    if (signals.quota || signals.paymentRequired || signals.ambiguous) return "stop";
    return undefined;
}

export function classifyBilling(error: unknown): BillingKind | undefined {
    const result = decision(error);
    return result === "stop" ? undefined : result;
}

export function unsafeRetry(error: unknown): boolean {
    return decision(error) === "stop";
}

const REASONS: Record<BillingKind, string> = {
    credits: "Insufficient credits",
    account: "Provider account unavailable",
};

/** Fixed human-readable label safe to persist, notify and report. */
export function billingReason(kind: BillingKind) {
    return REASONS[kind];
}
