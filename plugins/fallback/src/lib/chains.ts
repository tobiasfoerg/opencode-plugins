import { billingReason, classifyBilling, unsafeRetry } from "./billing.ts";
import type { Config, Cooldowns, ModelEntry, ModelRef, Rules } from "./types.ts";
import { isDisabled } from "./rules.ts";
import { specificPattern, validPattern } from "./patterns.ts";

// Only exact catalog entries may receive context. Some IDs include a slash.
export function parseRef(value: unknown): ModelRef {
    const parts = typeof value === "string" && /^([^/#*\s]+)\/([^#*\s]+)(?:#([^/#*\s]+))?$/u.exec(value);
    if (!parts || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error("Use an exact provider/model or provider/model#variant.");
    }
    return { providerID: parts[1], id: parts[2], ...(parts[3] ? { variant: parts[3] } : {}) };
}

export const MAX_CHAIN = 16;
export const CATCH_ALL = "*/*";

export const key = (model: ModelRef) => `${model.providerID}/${model.id}`;
// OpenCode materializes an omitted variant as "default" on session reads.
export const format = (model: ModelRef) =>
    key(model) + (model.variant && model.variant !== "default" ? "#" + model.variant : "");

export function object(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rules(input: unknown, patterns = false): Rules {
    if (!object(input) || Object.keys(input).length > 256) throw new Error("Expected up to 256 named chains.");
    for (const [name, chain] of Object.entries(input)) {
        if (patterns) {
            if (!validPattern(name))
                throw new Error("Use a source pattern like openai/* or */*free, without a variant.");
        } else if (
            !/^[^\s*#/\x00-\x1f\x7f]{1,160}$/u.test(name) ||
            ["__proto__", "prototype", "constructor"].includes(name)
        ) {
            throw new Error("Use a named agent or provider ID.");
        }
        if (!Array.isArray(chain) || !chain.length || chain.length > MAX_CHAIN) {
            throw new Error(`Choose between 1 and ${MAX_CHAIN} models for ${name}.`);
        }
        if (new Set(chain.map((entry) => key(parseRef(entry)))).size !== chain.length) {
            throw new Error(`Choose each model only once in ${name}, even across variants.`);
        }
    }
    return input as Rules;
}

export function validate(input: unknown): Config {
    if (
        !object(input) ||
        Object.keys(input).some((k) => !["agents", "providers", "patterns", "cooldownSeconds", "disabled"].includes(k))
    ) {
        throw new Error("Expected agents, providers, patterns, cooldownSeconds and optional disabled rules.");
    }
    const { agents = {}, providers = {}, cooldownSeconds = 600 } = input;
    if (
        typeof cooldownSeconds !== "number" ||
        !Number.isInteger(cooldownSeconds) ||
        cooldownSeconds < 1 ||
        cooldownSeconds > 86400
    ) {
        throw new Error("Cooldown must be a whole number between 1 and 86400 seconds.");
    }
    const config: Config = { agents: rules(agents), providers: rules(providers), cooldownSeconds };
    const patterns = rules(input.patterns === undefined ? {} : input.patterns, true);
    if (Object.keys(patterns).length) config.patterns = patterns;
    if (input.disabled === undefined) return config;
    if (
        !object(input.disabled) ||
        Object.keys(input.disabled).some((k) => !["agents", "providers", "patterns"].includes(k))
    ) {
        throw new Error("Expected disabled agent, provider and pattern lists.");
    }
    const disabled: NonNullable<Config["disabled"]> = { agents: [], providers: [] };
    for (const scope of ["agents", "providers", "patterns"] as const) {
        const names = input.disabled[scope] === undefined ? [] : input.disabled[scope];
        if (
            !Array.isArray(names) ||
            names.length > 256 ||
            names.some((n) => typeof n !== "string" || !Object.hasOwn(config[scope] ?? {}, n))
        ) {
            throw new Error(`Disable only existing rules in ${scope}.`);
        }
        if (names.length) disabled[scope] = [...new Set<string>(names)];
    }
    if (disabled.agents.length || disabled.providers.length || disabled.patterns) config.disabled = disabled;
    return config;
}

type CatalogItem = ModelRef & {
    enabled?: boolean;
    type?: string;
    variants?: readonly (string | { id: string })[];
};

export function catalog(models: readonly CatalogItem[]): ModelEntry[] {
    return models
        .filter((m) => m.enabled !== false && (!m.type || m.type === "chat"))
        .map((m) => ({
            providerID: m.providerID,
            id: m.id,
            variants: (m.variants || []).map((v) => (typeof v === "string" ? v : v.id)),
        }));
}

function supports(model: ModelEntry, ref: ModelRef) {
    return (
        model.providerID === ref.providerID &&
        model.id === ref.id &&
        (!ref.variant || ref.variant === "default" || model.variants.includes(ref.variant))
    );
}

export type Availability = "available" | "missing" | "variant";

export function availability(
    models: ModelEntry[],
    ref: ModelRef,
    index?: ReadonlyMap<string, ModelEntry>,
): Availability {
    let seen = false;
    if (index) {
        const model = index.get(`${ref.providerID}/${ref.id}`);
        if (!model) return "missing";
        seen = true;
        if (supports(model, ref)) return "available";
        // Duplicate catalog entries still share availability; only the
        // indexed first match is not enough when it lacks the variant.
    }
    for (const model of models) {
        if (model.providerID !== ref.providerID || model.id !== ref.id) continue;
        seen = true;
        if (supports(model, ref)) return "available";
    }
    return seen ? "variant" : "missing";
}

export function available(models: ModelEntry[], ref: ModelRef, index?: ReadonlyMap<string, ModelEntry>) {
    return availability(models, ref, index) === "available";
}

const refBase = (ref: string) => ref.split("#", 1)[0];

function withCatchAll(config: Config, base: string[], source?: string) {
    const chain: string[] = [];
    const seen = new Set<string>();
    const add = (ref: string) => {
        const model = refBase(ref);
        if (seen.has(model) || chain.length >= MAX_CHAIN) return;
        seen.add(model);
        chain.push(ref);
    };
    for (const ref of base) add(ref);
    const catchAll = config.patterns?.[CATCH_ALL];
    if (!catchAll || isDisabled(config, "patterns", CATCH_ALL)) return chain;
    const primary = refBase(source ?? base[0] ?? "");
    for (const ref of catchAll) {
        if (refBase(ref) !== primary) add(ref);
    }
    return chain;
}

export function ruleFor(config: Config, agent?: string, provider?: string, source?: string) {
    if (agent && Object.hasOwn(config.agents, agent)) {
        const disabled = isDisabled(config, "agents", agent);
        const base = config.agents[agent];
        return {
            id: `agent:${agent}`,
            disabled,
            chain: disabled ? base : withCatchAll(config, base, source),
        };
    }
    if (source && config.patterns) {
        const pattern = specificPattern(config.patterns, source);
        if (pattern) {
            const primary = refBase(source);
            const backups = config.patterns[pattern].filter((ref) => refBase(ref) !== primary);
            const disabled = isDisabled(config, "patterns", pattern);
            const base = [source, ...backups];
            return {
                id: `pattern:${pattern}`,
                disabled,
                chain: disabled ? base : withCatchAll(config, base, source),
            };
        }
    }
    if (provider && Object.hasOwn(config.providers, provider)) {
        const disabled = isDisabled(config, "providers", provider);
        const base = config.providers[provider];
        return {
            id: `provider:${provider}`,
            disabled,
            chain: disabled ? base : withCatchAll(config, base, source ?? base[0]),
        };
    }
    if (source && config.patterns && Object.hasOwn(config.patterns, CATCH_ALL)) {
        const primary = refBase(source);
        const backups = config.patterns[CATCH_ALL].filter((ref) => refBase(ref) !== primary);
        return {
            id: `pattern:${CATCH_ALL}`,
            disabled: isDisabled(config, "patterns", CATCH_ALL),
            chain: [source, ...backups],
        };
    }
}

export function chainFor(config: Config, agent?: string, provider?: string, source?: string): string[] {
    const rule = ruleFor(config, agent, provider, source);
    return rule && !rule.disabled ? rule.chain : [];
}

type Failure = {
    status?: number;
    type?: string;
    code?: string;
    message?: string;
    retryAfterMs?: number;
    response?: { body: string };
};

const SAFE_FAILURE =
    /provider\.auth|authenticat|unauthori[sz]ed|invalid[-_ ]?(?:api[-_ ]?)?key|sign[-_ ]?in|content[-_ ]?filter|safety|context[-_ ]?(?:length|overflow)|abort|cancel/i;

const LIMIT_TYPES = new Set([
    "provider.quota",
    "provider.rate-limit",
    "provider.internal",
    "provider.budget-limit",
    "provider.model-budget-limit",
    "provider.chatgpt-limit",
    "provider.chatgpt-workspace-limit",
    "provider.free-limit",
    "provider.go-limit",
]);

export function temporary(error: Failure) {
    if (unsafeRetry(error)) return false;
    if (billingExhaustion(error)) return false;
    const { status = 0, type = "", message = "" } = error;
    const text = `${type} ${message}`;
    if (SAFE_FAILURE.test(text)) {
        return false;
    }
    if (LIMIT_TYPES.has(type)) return true;
    if (status === 401 || status === 403) return false;
    if (/insufficient[-_ ]?(?:credits?|balance|funds)|credit balance/i.test(text)) return true;
    if (status === 402 || status === 429 || (status >= 500 && status < 600)) return true;
    if (status >= 400 && status < 500) return false;
    return /rate[-_ ]?limit|too many requests|quota|usage[-_ ]?limit|billing[-_ ]?(?:limit|cap)|insufficient[-_ ]?(?:credits?|balance)|credit balance|overload|capacity|service unavailable|server[-_ ]?error|bad gateway|gateway timeout/i.test(
        text,
    );
}

export const MAX_ATTEMPTED = 32;

export type BillingExhaustion = { providers: string[]; models: string[] };

// Structured, offline-safe classification: account/credit exhaustion is not a
// timed cooldown. Message and raw provider bodies are never persisted or shown.
export function billingExhaustion(error: Failure): boolean {
    return classifyBilling(error) !== undefined;
}

export function cleanBilling(value: unknown): BillingExhaustion | undefined {
    if (!object(value)) return undefined;
    const providers = Array.isArray(value.providers)
        ? [
              ...new Set(
                  value.providers.filter(
                      (item): item is string => typeof item === "string" && item.length > 0 && item.length <= 160,
                  ),
              ),
          ].sort()
        : [];
    const models = Array.isArray(value.models)
        ? [
              ...new Set(
                  value.models.flatMap((item) => {
                      if (typeof item !== "string" || item.length > 512) return [];
                      try {
                          return [key(parseRef(item))];
                      } catch {
                          return [];
                      }
                  }),
              ),
          ].sort()
        : [];
    return providers.length || models.length ? { providers, models } : undefined;
}

export function billingSkipped(ref: ModelRef, billing?: BillingExhaustion) {
    return Boolean(billing && (billing.providers.includes(ref.providerID) || billing.models.includes(key(ref))));
}

export function cleanAttempted(values: readonly unknown[] | undefined): string[] {
    const result: string[] = [];
    if (!values) return result;
    for (const value of values) {
        if (typeof value !== "string" || value.length > 512) continue;
        let canonical: string;
        try {
            canonical = key(parseRef(value));
        } catch {
            continue;
        }
        if (!result.includes(canonical)) result.push(canonical);
    }
    return result.length > MAX_ATTEMPTED ? result.slice(-MAX_ATTEMPTED) : result;
}

// Keep status text fixed and human-readable: provider messages may contain
// account or request details that must not be persisted or shown.
export function failureReason(error: Failure) {
    const type = error.type || "";
    const message = error.message || "";
    // Positive hard billing/account classification uses a fixed, sanitized
    // reason; ambiguous and unsafe failures are vetoed before routing.
    const billing = classifyBilling(error);
    if (billing) return billingReason(billing);
    if (type === "provider.budget-limit") return "Workspace usage limit";
    if (type === "provider.model-budget-limit") return "Model usage limit";
    if (type === "provider.chatgpt-limit") return "ChatGPT usage limit reached";
    if (type === "provider.chatgpt-workspace-limit") return "ChatGPT workspace usage limit";
    if (type === "provider.free-limit") return "Free usage limit reached";
    if (type === "provider.go-limit") return "OpenCode Go usage limit";
    if (/insufficient[-_ ]?(?:credits?|balance|funds)|credit balance/i.test(`${type} ${message}`))
        return "Insufficient credits";
    if (type === "provider.quota") return "Quota exceeded";
    if (type === "provider.transport") return "Network or transport failure";
    if (type === "provider.timeout") return "Provider timed out";
    if (error.status) return `HTTP ${error.status}`;
    if (type === "provider.rate-limit") return "Rate limit reached";
    if (type === "provider.unknown" || type === "provider.internal" || type === "provider.invalid-output")
        return "Provider unavailable";
    if (/usage[-_ ]?limit|subscription.*limit/i.test(`${type} ${message}`)) return "Usage limit reached";
    return "Provider unavailable";
}

// Console budget errors can include an absolute reset in either the top-level
// envelope or Google's ErrorInfo. Never persist the provider's raw response.
function limits(error: Failure, now: number) {
    let workspace = error.type === "provider.budget-limit";
    let delay = error.retryAfterMs ?? 0;
    const body = error.response?.body;
    if (body && body.length <= 65536 && body.includes("BudgetLimitError")) {
        try {
            const data = JSON.parse(body);
            const detail =
                Array.isArray(data?.error?.details) &&
                data.error.details.find((item: unknown) => object(item) && item.reason === "BudgetLimitError");
            const metadata = detail?.metadata ?? data?.metadata;
            if (detail || data?.error?.type === "BudgetLimitError") {
                if (metadata?.coverage === "all") workspace = true;
                const reset = typeof metadata?.resetsAt === "string" ? Date.parse(metadata.resetsAt) : NaN;
                if (Number.isFinite(reset)) delay = Math.max(delay, reset - now);
            }
        } catch {
            /* Keep the structured retry delay for malformed responses. */
        }
    }
    return { workspace, delay };
}

// Keep the original chain through a cross-provider retry. A manual selection
// can be outside that chain; it can only be restored on a new prompt.
export function fallback(
    chain: string[],
    models: ModelEntry[],
    current: ModelRef,
    previous: { failed: Cooldowns; attempted?: string[]; billing?: BillingExhaustion } | undefined,
    now: number,
    seconds: number,
    error: Failure = {},
) {
    const prior = cleanBilling(previous?.billing);
    if (unsafeRetry(error)) {
        // Ambiguous refusals and unsafe signals never switch, skip or cool down.
        return {
            target: undefined,
            failed: previous?.failed ?? {},
            attempted: cleanAttempted(previous?.attempted),
            workspace: false,
            ...(prior ? { billing: prior } : {}),
        };
    }
    // Keep attempts even if a short cooldown expires mid-turn. Prune on the next prompt.
    const limited = limits(error, now);
    const delay = limited.delay;
    const exhausted = billingExhaustion(error);
    const workspace = limited.workspace && !exhausted;
    const until = now + Math.max(seconds * 1000, Math.min(delay, 86400000));
    const failed = { ...previous?.failed };
    const billingProviders = new Set(prior?.providers);
    const billingModels = new Set(prior?.models);
    if (exhausted) {
        // Account/provider billing exhaustion is not a cooldown. Keep existing
        // transient cooldowns untouched and skip the provider immediately.
        billingProviders.add(current.providerID);
        billingModels.add(key(current));
    } else {
        failed[key(current)] = until;
        const entries = chain.map(parseRef);
        if (workspace) {
            for (const ref of entries) {
                if (ref.providerID === current.providerID) failed[key(ref)] = Math.max(failed[key(ref)] || 0, until);
            }
        }
    }
    const billing =
        billingProviders.size || billingModels.size
            ? { providers: [...billingProviders].sort(), models: [...billingModels].sort() }
            : undefined;
    const attempted = cleanAttempted(previous?.attempted);
    const currentKey = key(current);
    if (!attempted.includes(currentKey)) attempted.push(currentKey);
    const attemptedSet = new Set(attempted);
    const entries = chain.map(parseRef);
    const target = entries.find(
        (ref) =>
            !failed[key(ref)] && !attemptedSet.has(key(ref)) && !billingSkipped(ref, billing) && available(models, ref),
    );
    return {
        target: target && format(target),
        failed,
        attempted: attempted.length > MAX_ATTEMPTED ? attempted.slice(-MAX_ATTEMPTED) : attempted,
        workspace,
        ...(billing ? { billing } : {}),
    };
}

export function recover(
    chain: string[],
    models: ModelEntry[],
    route: { preferred: string; failed: Cooldowns; billing?: BillingExhaustion },
    now: number,
) {
    const billing = cleanBilling(route.billing);
    const ordered = [route.preferred, ...chain];
    return ordered
        .map(parseRef)
        .find((ref) => !(route.failed[key(ref)] > now) && !billingSkipped(ref, billing) && available(models, ref));
}

// Prompt admission and its read-only explanation must use identical exclusions.
export function recoveryPlan(
    chain: string[],
    models: ModelEntry[],
    preferred: string,
    route: { failed: Cooldowns; billing?: BillingExhaustion } | undefined,
    now: number,
) {
    const allowedRefs = [preferred, ...chain].map(parseRef);
    const allowed = new Set(allowedRefs.map(key));
    const providers = new Set(allowedRefs.map((entry) => entry.providerID));
    const failed = !chain.length
        ? {}
        : Object.fromEntries(
              Object.entries(route?.failed || {}).filter(([ref, until]) => until > now && allowed.has(ref)),
          );
    const billing =
        route?.billing &&
        cleanBilling({
            providers: route.billing.providers.filter((id) => providers.has(id)),
            models: route.billing.models.filter((ref) => allowed.has(ref)),
        });
    const next = recover(chain, models, { preferred, failed, billing }, now);
    return { allowedRefs, failed, billing, next };
}

export function noModelReason(input: { cooling: boolean; billing: boolean }) {
    if (input.cooling) {
        return input.billing
            ? "All eligible models are cooling down or blocked by a billing or account issue. Check provider access or wait for recovery, then run /fallback reset."
            : "All eligible models are cooling down. Wait for recovery or run /fallback reset.";
    }
    if (input.billing)
        return "All eligible models are blocked by a billing or account issue. Check provider access, then run /fallback reset.";
    return "No configured model is available. Use /fallback edit or select a model.";
}
