import type { Config, Rules, Scope, Settings } from "./types";
import { applicablePattern, providerNamesFor, setDisabled, validRefFor, visibleAgentsFor } from "./setup";

export function base(ref: string) {
    return ref.split("#")[0];
}

export function targets(state: Settings | undefined, scope: Scope) {
    if (!state) return [];
    const known = scope === "agents" ? visibleAgentsFor(state) : scope === "providers" ? providerNamesFor(state) : [];
    return [...new Set([...Object.keys(state.config[scope] || {}), ...known])];
}

export function ruleDetails(state: Settings, scope: Scope, name: string) {
    const { config } = state;
    const rules: Rules = config[scope] ?? {};
    const storedChain = Array.isArray(rules[name]) ? rules[name] : [];
    const primary = scope === "agents" ? state.agentModels?.[name] : undefined;
    const origin = primary?.split("/")[0];
    const pattern = scope === "agents" && primary ? applicablePattern(config, primary) : undefined;
    const inherited =
        !storedChain.length &&
        origin &&
        (pattern && primary
            ? [primary, ...(config.patterns?.[pattern] || []).filter((ref) => base(ref) !== base(primary))]
            : config.providers[origin]);
    const chain = storedChain.length ? storedChain : primary && validRefFor(state, primary) ? [primary] : [];
    return { rules, storedChain, origin, pattern, inherited, chain };
}

export function updateChain(config: Config, scope: Scope, name: string, rules: Rules, entries: string[]) {
    if (entries.length) {
        if (scope === "patterns") config.patterns = rules;
        rules[name] = entries;
    } else {
        delete rules[name];
        setDisabled(config, scope, name, false);
        if (scope === "patterns" && !Object.keys(rules).length) delete config.patterns;
    }
}
