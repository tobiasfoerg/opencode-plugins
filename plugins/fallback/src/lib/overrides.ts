import { object, validate } from "./chains.ts";
import type { Config, Scope } from "./types.ts";

const scopes: Scope[] = ["agents", "providers", "patterns"];
type Rule = { chain: string[]; disabled: boolean } | { chain: null } | { disabled: boolean };
type Overrides = Partial<Record<Scope, Record<string, Rule>>> & {
    version: 2;
    cooldownSeconds?: number;
    // Older releases stored a full snapshot, including implicit removals.
    // When present, only these explicitly reset keys may inherit options.
    legacyInherit?: string[];
};
type Base = { config: Config; explicitCooldown: boolean };
export type ResolvedConfig = {
    config: Config;
    sources: Record<string, "ui" | "options" | "default">;
    legacy: boolean;
    fingerprint: string;
};

function resetKey(key: string): [Scope, string] | undefined {
    if (key === "cooldownSeconds") return;
    if (typeof key !== "string") throw new Error("Invalid reset selection.");
    const index = key.indexOf(":");
    const scope = key.slice(0, index) as Scope;
    const name = key.slice(index + 1);
    if (index < 1 || !scopes.includes(scope) || !name) throw new Error("Invalid reset selection.");
    validate({ [scope]: { [name]: ["check/model"] } });
    return [scope, name];
}

function migrate(config: Config): Overrides {
    const record: Overrides = { version: 2, cooldownSeconds: config.cooldownSeconds, legacyInherit: [] };
    for (const scope of scopes) {
        for (const [name, chain] of Object.entries(config[scope] ?? {})) {
            (record[scope] ??= {})[name] = { chain, disabled: config.disabled?.[scope]?.includes(name) ?? false };
        }
    }
    return record;
}

function readOverrides(raw: unknown): Overrides {
    if (raw === undefined) return { version: 2 };
    if (!object(raw) || !Object.hasOwn(raw, "version")) return migrate(validate(raw));
    const invalid = () => new Error("Invalid saved overrides.");
    if (
        raw.version !== 2 ||
        Object.keys(raw).some((k) => !["version", "cooldownSeconds", "legacyInherit", ...scopes].includes(k))
    )
        throw invalid();
    if (raw.legacyInherit !== undefined) {
        if (!Array.isArray(raw.legacyInherit)) throw invalid();
        raw.legacyInherit.forEach(resetKey);
    }
    validate({ cooldownSeconds: raw.cooldownSeconds });
    for (const scope of scopes) {
        const rules = raw[scope];
        if (rules === undefined) continue;
        if (!object(rules)) throw invalid();
        for (const [name, rule] of Object.entries(rules)) {
            if (!object(rule) || Object.keys(rule).some((k) => k !== "chain" && k !== "disabled")) throw invalid();
            if (rule.chain === null ? rule.disabled !== undefined : typeof rule.disabled !== "boolean") throw invalid();
            validate({ [scope]: { [name]: rule.chain ?? ["check/model"] } });
        }
    }
    return raw as Overrides;
}

function resolve(base: Base, record: Overrides, persisted = true): ResolvedConfig {
    const lifted = new Set(record.legacyInherit);
    const masked = (key: string) => record.legacyInherit !== undefined && !lifted.has(key);
    const sources: ResolvedConfig["sources"] = {
        cooldownSeconds: record.cooldownSeconds !== undefined ? "ui" : base.explicitCooldown ? "options" : "default",
    };
    const config: Config = {
        agents: {},
        providers: {},
        cooldownSeconds: record.cooldownSeconds ?? base.config.cooldownSeconds,
    };
    const disabled: NonNullable<Config["disabled"]> = { agents: [], providers: [] };
    for (const scope of scopes) {
        const inherited = base.config[scope] ?? {};
        const edits = record[scope] ?? {};
        // Setup uses the first configured chain as its suggested template.
        const names = new Set([...Object.keys(edits), ...Object.keys(inherited)]);
        for (const name of names) {
            const key = `${scope}:${name}`;
            const edit = Object.hasOwn(edits, name) ? edits[name] : undefined;
            sources[key] = edit || masked(key) ? "ui" : "options";
            const chain =
                edit && "chain" in edit
                    ? edit.chain
                    : !masked(key) && Object.hasOwn(inherited, name)
                      ? inherited[name]
                      : undefined;
            if (!chain) continue;
            (config[scope] ??= {})[name] = [...chain];
            if (edit && "disabled" in edit ? edit.disabled : base.config.disabled?.[scope]?.includes(name)) {
                (disabled[scope] ??= []).push(name);
            }
        }
    }
    // Include inherited defaults even when shadowed: a reset must still refer
    // to the defaults visible when the editor opened.
    return {
        config: validate({ ...config, disabled }),
        sources,
        legacy: record.legacyInherit !== undefined,
        fingerprint: JSON.stringify([base, persisted ? record : null]),
    };
}

export function loadConfig(options: unknown, saved: unknown) {
    if (!object(options)) throw new Error("Expected plugin options.");
    const { reports: _, ...routing } = options;
    const base = { config: validate(routing), explicitCooldown: routing.cooldownSeconds !== undefined };
    const stored = readOverrides(saved);
    return { base, stored, resolved: resolve(base, stored, saved !== undefined) };
}

export function saveConfig(loaded: ReturnType<typeof loadConfig>, input: Config, reset?: true | string[]) {
    const {
        base,
        resolved: { config: current },
    } = loaded;
    const stored: Overrides = reset === true ? { version: 2 } : structuredClone(loaded.stored);
    if (reset !== undefined) {
        if (reset !== true) {
            if (!Array.isArray(reset) || !reset.length) throw new Error("Invalid reset selection.");
            for (const key of reset) {
                const parsed = resetKey(key);
                if (!parsed) delete stored.cooldownSeconds;
                else {
                    const [scope, name] = parsed;
                    const rules = stored[scope];
                    if (rules) {
                        delete rules[name];
                        if (!Object.keys(rules).length) delete stored[scope];
                    }
                }
                if (stored.legacyInherit && !stored.legacyInherit.includes(key)) stored.legacyInherit.push(key);
            }
        }
    } else {
        if (input.cooldownSeconds !== current.cooldownSeconds) stored.cooldownSeconds = input.cooldownSeconds;
        for (const scope of scopes) {
            const before = current[scope] ?? {};
            const after = input[scope] ?? {};
            for (const name of new Set([...Object.keys(after), ...Object.keys(before)])) {
                const disabled = input.disabled?.[scope]?.includes(name) ?? false;
                if (!Object.hasOwn(after, name)) {
                    (stored[scope] ??= {})[name] = { chain: null };
                } else if (
                    !Object.hasOwn(before, name) ||
                    JSON.stringify(before[name]) !== JSON.stringify(after[name])
                ) {
                    (stored[scope] ??= {})[name] = { chain: [...after[name]], disabled };
                } else if (disabled !== (current.disabled?.[scope]?.includes(name) ?? false)) {
                    // A toggle alone must never copy a project's models to another location.
                    const rules = (stored[scope] ??= {});
                    rules[name] = { ...(Object.hasOwn(rules, name) ? rules[name] : {}), disabled };
                }
            }
        }
    }
    return { stored, resolved: resolve(base, stored) };
}
