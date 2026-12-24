import type { Config, Rules, Scope, Settings } from "./types";
import { chainFor } from "./chains.ts";
import { applicablePattern, providerNamesFor, setDisabled, validRefFor, visibleAgentsFor } from "./setup";

export type SettingSource = "ui" | "options" | "default";

export const settingKey = (scope: Scope, name: string) => `${scope}:${name}`;

export function sourcesFor(state: Settings | undefined): Record<string, SettingSource> | undefined {
    return state?.sources;
}

export function isLegacy(state: Settings | undefined) {
    return state?.legacy === true;
}

export function hasSettingSource(state: Settings | undefined, key: string) {
    const sources = sourcesFor(state);
    return !!sources && Object.hasOwn(sources, key);
}

function configHasSetting(state: Settings, key: string) {
    if (key === "cooldownSeconds") return true;
    const separator = key.indexOf(":");
    if (separator < 1) return false;
    const scope = key.slice(0, separator);
    const name = key.slice(separator + 1);
    if (!name) return false;
    if (scope === "patterns") return Object.hasOwn(state.config.patterns ?? {}, name);
    if (scope === "agents" || scope === "providers") return Object.hasOwn(state.config[scope], name);
    return false;
}

export function sourceFor(state: Settings | undefined, key: string): SettingSource | undefined {
    if (!state) return undefined;
    const sources = sourcesFor(state);
    if (sources && Object.hasOwn(sources, key)) return sources[key];
    if (isLegacy(state) && configHasSetting(state, key)) return "ui";
    return undefined;
}

export function hasOverrides(state: Settings | undefined) {
    if (isLegacy(state)) return true;
    return Object.values(sourcesFor(state) ?? {}).some((source) => source === "ui");
}

export function base(ref: string) {
    return ref.split("#")[0];
}

export function targets(state: Settings | undefined, scope: Scope) {
    if (!state) return [];
    const known = scope === "agents" ? visibleAgentsFor(state) : scope === "providers" ? providerNamesFor(state) : [];
    const sourced = Object.keys(sourcesFor(state) ?? {})
        .filter((key) => key.startsWith(`${scope}:`))
        .map((key) => key.slice(scope.length + 1));
    return [...new Set([...Object.keys(state.config[scope] || {}), ...known, ...sourced])];
}

export function ruleDetails(state: Settings, scope: Scope, name: string) {
    const { config } = state;
    const rules: Rules = config[scope] ?? {};
    const storedChain = Array.isArray(rules[name]) ? rules[name] : [];
    const primary = scope === "agents" ? state.agentModels?.[name] : undefined;
    const origin = primary?.split("/")[0];
    const pattern = scope === "agents" && primary ? applicablePattern(config, primary) : undefined;
    const inherited =
        !storedChain.length && origin && primary
            ? (() => {
                  const effective = chainFor(config, name, origin, primary);
                  return effective.length ? effective : undefined;
              })()
            : undefined;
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
