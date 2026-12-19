import type { Config, ModelEntry, Scope } from "./types.ts";
import { modelIndex } from "./catalog-index.ts";

export function isDisabled(config: Config, scope: Scope, name: string) {
    return config.disabled?.[scope]?.includes(name) ?? false;
}

export function setDisabled(config: Config, scope: Scope, name: string, disabled: boolean) {
    if (isDisabled(config, scope, name) === disabled) return;
    const lists: NonNullable<Config["disabled"]> = (config.disabled ??= { agents: [], providers: [] });
    const names = lists[scope] ?? [];
    lists[scope] = disabled ? [...names, name] : names.filter((id) => id !== name);
    if (!lists.patterns?.length) delete lists.patterns;
    if (!lists.agents.length && !lists.providers.length && !lists.patterns) delete config.disabled;
}

export function diagnostics(
    chain: string[],
    models: ModelEntry[],
    index: ReadonlyMap<string, ModelEntry> = modelIndex(models),
) {
    const warnings: string[] = [];
    let eligible = 0;
    for (const entry of chain) {
        const [ref, variant] = entry.split("#", 2);
        const model = index.get(ref);
        if (!model) warnings.push(`Unavailable model: ${ref}`);
        else if (variant && variant !== "default" && !model.variants.includes(variant)) {
            warnings.push(`Unsupported variant: ${entry}`);
        } else if (++eligible > 11) {
            warnings.push(`Beyond the first 11 attempts: ${entry}`);
        }
    }
    if (eligible > 10)
        warnings.push("OpenCode allows 10 retries. A manual selection outside the chain uses the first attempt.");
    if (chain.length && !eligible) warnings.push("No usable model in this chain.");
    return warnings;
}
