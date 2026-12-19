import type { Config, Cooldowns, ModelEntry, ModelRef, Rules } from "./types.ts";
import { isDisabled } from "./rules.ts";
import { applicablePattern, validPattern } from "./patterns.ts";

// Only exact catalog entries may receive context. Some IDs include a slash.
export function parseRef(value: unknown): ModelRef {
    const parts = typeof value === "string" && /^([^/#*\s]+)\/([^#*\s]+)(?:#([^/#*\s]+))?$/u.exec(value);
    if (!parts || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error("Use an exact provider/model or provider/model#variant.");
    }
    return { providerID: parts[1], id: parts[2], ...(parts[3] ? { variant: parts[3] } : {}) };
}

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
        if (!Array.isArray(chain) || !chain.length || chain.length > 16) {
            throw new Error(`Choose between 1 and 16 models for ${name}.`);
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

export function available(models: ModelEntry[], ref: ModelRef, index?: ReadonlyMap<string, ModelEntry>) {
    if (index) {
        const model = index.get(`${ref.providerID}/${ref.id}`);
        if (!model) return false;
        if (supports(model, ref)) return true;
        // Duplicate catalog entries still share availability; only the
        // indexed first match is not enough when it lacks the variant.
    }
    for (const model of models) if (supports(model, ref)) return true;
    return false;
}

export function ruleFor(config: Config, agent?: string, provider?: string, source?: string) {
    if (agent && Object.hasOwn(config.agents, agent)) {
        return { id: `agent:${agent}`, disabled: isDisabled(config, "agents", agent), chain: config.agents[agent] };
    }
    if (source && config.patterns) {
        const pattern = applicablePattern(config, source);
        if (pattern) {
            const primary = source.split("#")[0];
            const backups = config.patterns[pattern].filter((ref) => ref.split("#")[0] !== primary);
            return {
                id: `pattern:${pattern}`,
                disabled: isDisabled(config, "patterns", pattern),
                chain: [source, ...backups],
            };
        }
    }
    if (provider && Object.hasOwn(config.providers, provider)) {
        return {
            id: `provider:${provider}`,
            disabled: isDisabled(config, "providers", provider),
            chain: config.providers[provider],
        };
    }
}

export function chainFor(config: Config, agent?: string, provider?: string, source?: string): string[] {
    const rule = ruleFor(config, agent, provider, source);
    return rule && !rule.disabled ? rule.chain : [];
}

type Failure = { status?: number; type?: string; message?: string; retryAfterMs?: number; response?: { body: string } };

export function temporary(error: Failure) {
    const { status = 0, type = "", message = "" } = error;
    const text = `${type} ${message}`;
    if (
        status === 401 ||
        status === 403 ||
        /provider\.auth|authenticat|unauthori[sz]ed|invalid[-_ ]?(?:api[-_ ]?)?key|sign[-_ ]?in|content[-_ ]?filter|safety|context[-_ ]?(?:length|overflow)|abort|cancel/i.test(
            text,
        )
    ) {
        return false;
    }
    if (
        [
            "provider.quota",
            "provider.rate-limit",
            "provider.internal",
            "provider.budget-limit",
            "provider.model-budget-limit",
        ].includes(type)
    )
        return true;
    if (status === 402 || status === 429 || (status >= 500 && status < 600)) return true;
    if (status >= 400 && status < 500) return false;
    return /rate[-_ ]?limit|too many requests|quota|usage[-_ ]?limit|billing[-_ ]?(?:limit|cap)|insufficient[-_ ]?(?:credits?|balance)|credit balance|overload|capacity|service unavailable|server[-_ ]?error|bad gateway|gateway timeout/i.test(
        text,
    );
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
    previous: { failed: Cooldowns } | undefined,
    now: number,
    seconds: number,
    error: Failure = {},
) {
    // Keep attempts even if a short cooldown expires mid-turn. Prune on the next prompt.
    const { workspace, delay } = limits(error, now);
    const until = now + Math.max(seconds * 1000, Math.min(delay, 86400000));
    const failed = { ...previous?.failed, [key(current)]: until };
    const entries = chain.map(parseRef);
    if (workspace) {
        for (const ref of entries) {
            if (ref.providerID === current.providerID) failed[key(ref)] = Math.max(failed[key(ref)] || 0, until);
        }
    }
    const target = entries.find((ref) => !failed[key(ref)] && available(models, ref));
    return { target: target && format(target), failed, workspace };
}

export function recover(
    chain: string[],
    models: ModelEntry[],
    route: { preferred: string; failed: Cooldowns },
    now: number,
) {
    const ordered = [route.preferred, ...chain];
    return ordered.map(parseRef).find((ref) => !(route.failed[key(ref)] > now) && available(models, ref));
}
