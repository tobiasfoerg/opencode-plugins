import type { ModelEntry, Rules, Scope, Settings, Status } from "./types.ts";
import { modelIndex } from "./catalog-index.ts";
import { diagnostics, isDisabled } from "./rules.ts";
import { isFree, suggestions, validRef, visibleAgents } from "./suggestions.ts";
import { applicablePattern, expand, validPattern } from "./patterns.ts";
export { applicablePattern, expand, matches, validPattern } from "./patterns.ts";
export { validRef, visibleAgents } from "./suggestions.ts";
export { diagnostics, isDisabled, setDisabled } from "./rules.ts";

type CatalogCache = {
    index: ReadonlyMap<string, ModelEntry>;
    providerNames: string[];
    providers: string[];
    providerModels: ReadonlyMap<string, string[]>;
    visibleAgents: string[];
    visibleAgentSet: ReadonlySet<string>;
    expansions: Map<string, string[]>;
};

const catalogs = new WeakMap<Settings, CatalogCache>();

// Settings snapshots keep their catalog fields immutable; only config is edited
// in place by drafts. Cache everything derived from models and agents per snapshot.
function catalogOf(settings: Settings): CatalogCache {
    const existing = catalogs.get(settings);
    if (existing) return existing;
    const index = modelIndex(settings.models);
    const providerNames: string[] = [];
    const providerModelSets = new Map<string, Set<string>>();
    for (const model of settings.models) {
        let ids = providerModelSets.get(model.providerID);
        if (!ids) {
            ids = new Set();
            providerModelSets.set(model.providerID, ids);
            providerNames.push(model.providerID);
        }
        ids.add(model.id);
    }
    const providerModels = new Map<string, string[]>();
    for (const [provider, ids] of providerModelSets) providerModels.set(provider, [...ids].sort());
    const agents = visibleAgents(settings);
    const cache: CatalogCache = {
        index,
        providerNames,
        providers: [...providerNames].sort(),
        providerModels,
        visibleAgents: agents,
        visibleAgentSet: new Set(agents),
        expansions: new Map(),
    };
    catalogs.set(settings, cache);
    return cache;
}

export function modelIndexFor(settings: Settings): ReadonlyMap<string, ModelEntry> {
    return catalogOf(settings).index;
}

export function providerNamesFor(settings: Settings): string[] {
    return catalogOf(settings).providerNames;
}

export function providersFor(settings: Settings): string[] {
    return catalogOf(settings).providers;
}

export function modelsForProvider(settings: Settings, provider: string): string[] {
    return catalogOf(settings).providerModels.get(provider) ?? [];
}

export function visibleAgentsFor(settings: Settings): string[] {
    return catalogOf(settings).visibleAgents;
}

export function expandFor(settings: Settings, pattern: string): string[] {
    if (!validPattern(pattern)) return [];
    const cache = catalogOf(settings);
    let matches = cache.expansions.get(pattern);
    if (!matches) {
        matches = expand(pattern, settings.models);
        cache.expansions.set(pattern, matches);
    }
    return matches;
}

export function validRefFor(settings: Settings, ref: string) {
    return validRef(ref, settings.models, modelIndexFor(settings));
}

export function diagnosticsFor(settings: Settings, chain: string[]) {
    return diagnostics(chain, settings.models, modelIndexFor(settings));
}

type Choice = { value: string; label: string; description?: string };
type Answer = Promise<string | null | undefined>;
export type Guide = {
    select(this: void, title: string, options: Choice[], current?: string): Answer;
    multi?(title: string, choices: Choice[], description?: string): Promise<string[] | undefined>;
    snapshot?(models: Settings["models"], limit: number): Promise<string[]>;
    confirm(title: string, body: string): Promise<boolean | undefined>;
};

export function statusLines(status: Status, now: number) {
    const lines = [
        `Selected: ${status.selected || "Server default"}`,
        status.rule ? `Rule: ${status.rule}${status.disabled ? " (disabled)" : ""}` : "No fallback rule for this agent",
    ];
    lines.push(status.chain.join(" → ") || "Run /fallback init to create a chain.");
    if (status.preferred) lines.push("Recover to: " + status.preferred);
    if (status.lastFailure) {
        const { model, reason, at } = status.lastFailure;
        lines.push(`Last failure: ${model} · ${reason} · ${Math.max(0, Math.floor((now - at) / 1000))}s ago`);
    }
    if (status.attempted?.length) lines.push(`Attempted or skipped this turn: ${status.attempted.join(", ")}`);
    for (const [ref, until] of Object.entries(status.cooldowns)) {
        lines.push(`${ref} · ${Math.max(0, Math.ceil((until - now) / 1000))}s left`);
    }
    return [...lines, ...(status.diagnostics || [])];
}

export async function chooseVariant(guide: Guide, ref: string, variants: string[], current?: string) {
    const choices = variants.filter((id) => id !== "default");
    const variant = choices.length
        ? await guide.select(
              `Variant for ${ref}`,
              [{ value: "default", label: "Default variant" }, ...choices.map((value) => ({ value, label: value }))],
              current || "default",
          )
        : "default";
    if (variant) return ref + (variant === "default" ? "" : "#" + variant);
}

export async function chooseModel(
    guide: Guide,
    catalog: Map<string, Settings["models"][number]>,
    title: string,
    extra: Choice[] = [],
) {
    const choices = [...extra, ...[...catalog.keys()].sort().map((value) => ({ value, label: value }))];
    const ref = await guide.select(title, choices);
    if (!ref || extra.some((option) => option.value === ref)) return ref;
    const model = catalog.get(ref);
    if (!model) throw new Error("Model unavailable. Reload Fallback settings.");
    return chooseVariant(guide, ref, model.variants);
}

// Single-select hosts can review one suggestion immediately or mark several.
export async function selectMany(
    guide: Guide,
    title: string,
    choices: Choice[],
    setupSummary?: string,
    modelLimit?: number,
) {
    const options = [...choices];
    if (setupSummary)
        options.push({
            value: "custom",
            label: "Customize instead",
            description: "Select alone to choose your own agent or provider and backup.",
        });
    if (guide.multi) {
        let selected = await guide.multi(title, options, setupSummary);
        while (selected?.includes("custom") && selected.length > 1) {
            selected = await guide.multi(title, options, "Select suggested agents or “Customize instead” by itself.");
        }
        return selected;
    }
    if (choices.length > 1)
        options.unshift({ value: "multiple", label: modelLimit ? "Select multiple models" : "Select multiple agents" });
    if (modelLimit && choices.length > 1 && choices.length <= modelLimit) {
        options.unshift({ value: "all", label: `All ${choices.length} matches` });
    }
    const value = await guide.select(title, options);
    if (!value) return;
    if (value === "all" && modelLimit) return choices.map((c) => c.value);
    if (value !== "multiple") return [value];
    const marked = new Set<string>();
    while (true) {
        const next = await guide.select(title, [
            ...(marked.size ? [{ value: "review", label: `Review selected (${marked.size})` }] : []),
            ...choices.map((c) => ({ ...c, label: `${marked.has(c.value) ? "✓ " : ""}${c.label}` })),
        ]);
        if (!next) return;
        if (next === "review") return [...marked];
        if (!marked.delete(next)) marked.add(next);
    }
}

export async function snapshotModels(guide: Guide, pattern: string, remaining: Settings["models"], limit: number) {
    if (!validPattern(pattern)) throw new Error("Use provider/model with * wildcards and no variant.");
    const matches = expand(pattern, remaining);
    if (!matches.length) throw new Error(`No additional models match ${pattern}.`);
    const choices = matches.map((value) => ({ value, label: value }));
    let title = `Snapshot ${pattern} · choose up to ${limit}`;
    while (true) {
        const selected = await selectMany(guide, title, choices, undefined, limit);
        if (!selected) return [];
        const refs = matches.filter((ref) => selected.includes(ref));
        if (refs.length <= limit) return refs;
        title = `Selected ${refs.length} models. Choose up to ${limit}.`;
    }
}

function backupsFor(settings: Settings, source: string[], primary: string) {
    const seen = new Set([primary.split("#")[0]]);
    return source.slice(1).filter((ref) => {
        const model = ref.split("#")[0];
        if (seen.has(model) || !validRefFor(settings, ref) || (isFree(primary) && !isFree(ref))) return false;
        seen.add(model);
        return true;
    });
}

function copyPrimary(settings: Settings, name: string, cache: CatalogCache) {
    const primary = settings.agentModels?.[name];
    if (
        !cache.visibleAgentSet.has(name) ||
        !primary ||
        !validRefFor(settings, primary) ||
        Object.hasOwn(settings.config.agents, name) ||
        applicablePattern(settings.config, primary) ||
        Object.hasOwn(settings.config.providers, primary.split("/")[0])
    )
        return;
    return primary;
}

export function copyBackups(settings: Settings, source: string[], targets: string[]) {
    const cache = catalogOf(settings);
    const agents: Rules = {};
    const skipped: string[] = [];
    for (const name of new Set(targets)) {
        const primary = copyPrimary(settings, name, cache);
        if (primary) {
            const backups = backupsFor(settings, source, primary);
            if (backups.length) {
                agents[name] = [primary, ...backups];
                continue;
            }
        }
        skipped.push(name);
    }
    return { agents, skipped };
}

// Build every copyable draft chain for one target agent, checking target
// eligibility once instead of once per source agent.
export function copySources(settings: Settings, target: string) {
    const copies = new Map<string, string[]>();
    const cache = catalogOf(settings);
    const primary = copyPrimary(settings, target, cache);
    if (!primary) return copies;
    for (const [source, entries] of Object.entries(settings.config.agents)) {
        if (isDisabled(settings.config, "agents", source)) continue;
        const backups = backupsFor(settings, entries, primary);
        if (backups.length) copies.set(source, [primary, ...backups]);
    }
    return copies;
}

export async function selectCopies(settings: Settings, source: string[], guide: Guide) {
    const { agents } = copyBackups(settings, source, visibleAgentsFor(settings));
    const choices = Object.entries(agents).map(([name, chain]) => ({
        value: `agents:${name}`,
        label: `${name} · ${chain.join(" → ")}`,
    }));
    if (!choices.length) throw new Error("No unconfigured agents can use these backups.");
    const selected = await selectMany(guide, "Apply backups · keep each primary", choices);
    if (!selected?.length) return;
    return Object.fromEntries(Object.entries(agents).filter(([name]) => selected.includes(`agents:${name}`)));
}

export function targets(settings: Settings, current?: string, includeExisting = false) {
    const { config, agentModels } = settings;
    const agents = visibleAgentsFor(settings);
    const providers = providersFor(settings);
    const options: Choice[] = [];
    for (const scope of ["agents", "providers"] as const) {
        const names = scope === "agents" ? agents : providers;
        for (const name of new Set([...names, ...Object.keys(config[scope])])) {
            const chain = config[scope][name];
            if (chain && !includeExisting) continue;
            const primary = scope === "agents" ? agentModels?.[name] : undefined;
            const provider = primary?.split("/")[0];
            const pattern = primary && applicablePattern(config, primary);
            const inherited = provider && config.providers[provider];
            const summary = chain
                ? isDisabled(config, scope, name)
                    ? "Disabled"
                    : `${chain.length} model${chain.length === 1 ? "" : "s"}`
                : pattern
                  ? `Override ${pattern}`
                  : inherited
                    ? `Override ${provider} default`
                    : "Add fallback";
            const option = {
                value: `${scope}:${name}`,
                label: `${scope === "providers" ? "Provider: " : ""}${name} · ${summary}`,
                description: chain?.join(" → ") || primary,
            };
            if (scope === "agents" && name === current) options.unshift(option);
            else options.push(option);
        }
    }
    return options;
}

export async function reviewNew(settings: Settings, guide: Guide, scope: Exclude<Scope, "patterns">, rules: Rules) {
    const { config, revision } = settings;
    const names = Object.keys(rules);
    if (!names.length) return;
    const lines: string[] = [];
    for (const [name, chain] of Object.entries(rules)) {
        if (Object.hasOwn(config[scope], name)) throw new Error(`${name} already has a chain. Use /fallback edit.`);
        const primary = scope === "agents" && settings.agentModels?.[name];
        const provider = primary && primary.split("/")[0];
        const pattern = primary && applicablePattern(config, primary);
        const override = scope === "agents" && provider && config.providers[provider];
        lines.push(`${scope === "agents" ? "Agent" : "Provider"}: ${name}`);
        if (pattern) lines.push(`This overrides model pattern ${pattern}.`);
        else if (override) lines.push(`This overrides ${provider} default: ${override.join(" → ")}`);
        lines.push(chain.join(" → "), ...diagnosticsFor(settings, chain));
    }
    lines.push(
        `Cooldown: ${config.cooldownSeconds}s`,
        "Listed providers may receive conversation context and charge for usage.",
    );
    if (!(await guide.confirm("Save these server-wide settings?", lines.join("\n")))) return;
    const updated = { ...config, [scope]: { ...config[scope], ...rules } };
    return { scope, name: names[0], count: names.length, input: { revision, config: updated } };
}

export async function newChain(settings: Settings, guide: Guide, scope: Exclude<Scope, "patterns">, name: string) {
    const catalog = new Map(modelIndexFor(settings));
    if (catalog.size < 2) throw new Error("Connect at least two chat models to create a chain.");
    const preferred = scope === "agents" && settings.agentModels?.[name];
    const primary =
        preferred && validRefFor(settings, preferred)
            ? preferred
            : await chooseModel(guide, catalog, `Choose the primary model for ${name}`);
    if (!primary) return;
    catalog.delete(primary.split("#")[0]);
    const copies = new Map<string, string[]>();
    const extra: Choice[] = [];
    if (guide.snapshot) extra.push({ value: "glob", label: "Add backups by pattern" });
    for (const [agent, chain] of Object.entries(settings.config.agents)) {
        if (isDisabled(settings.config, "agents", agent)) continue;
        const backups = backupsFor(settings, chain, primary);
        if (!backups.length) continue;
        const value = `copy:${agent}`;
        copies.set(value, backups);
        extra.push({ value, label: `Copy backups from ${agent}`, description: backups.join(" → ") });
    }
    const choice = await chooseModel(guide, catalog, `Add backup for ${name} · ${primary}`, extra);
    if (!choice) return;
    const backups =
        choice === "glob" && guide.snapshot
            ? await guide.snapshot([...catalog.values()], 15)
            : copies.get(choice) || [choice];
    if (!backups.length) return;
    return reviewNew(settings, guide, scope, { [name]: [primary, ...backups] });
}

export async function setupChain(settings: Settings, currentAgent: string | undefined, guide: Guide) {
    const { config, models } = settings;
    if (models.length < 2) throw new Error("Connect at least two chat models to create a chain.");
    const visible = visibleAgentsFor(settings);
    const configured = visible.filter((name) => Object.hasOwn(config.agents, name));
    const proposals = suggestions(settings).filter((s) => s.backups.length);
    const title = `Fallback · ${configured.length}/${visible.length} agents configured`;
    if (proposals.length) {
        const summary = [
            `${models.length} models · ${config.cooldownSeconds}s cooldown`,
            ...(configured.length ? [`Agent rules: ${configured.join(", ")}`] : []),
            ...(Object.keys(config.providers).length
                ? [`Provider defaults: ${Object.keys(config.providers).join(", ")}`]
                : []),
            ...(config.patterns ? [`Model patterns: ${Object.keys(config.patterns).join(", ")}`] : []),
        ].join("\n");
        const active = proposals.findIndex((s) => s.name === currentAgent);
        if (active > 0) proposals.unshift(...proposals.splice(active, 1));
        const choices = proposals.map(({ name, primary, backups, reason }) => ({
            value: `agents:${name}`,
            label: `${name} → ${backups.join(" → ")}`,
            description: `Primary: ${primary}\n${reason}`,
        }));
        const selected = await selectMany(guide, title, choices, summary);
        if (!selected?.length) return;
        if (!selected.includes("custom")) {
            const rules = Object.fromEntries(
                proposals
                    .filter((s) => selected.includes(`agents:${s.name}`))
                    .map((s) => [s.name, [s.primary, ...s.backups]]),
            );
            return reviewNew(settings, guide, "agents", rules);
        }
    }
    const options = targets(settings, currentAgent);
    if (!options.length) throw new Error("All rules are configured. Use /fallback edit.");
    const target = await guide.select("Customize a chain", options, options[0].value);
    if (!target || !options.some((o) => o.value === target)) return;
    const scope = target.startsWith("agents:") ? "agents" : "providers";
    return newChain(settings, guide, scope, target.slice(scope.length + 1));
}
