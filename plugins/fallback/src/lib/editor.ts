import { key, parseRef, validate } from "./chains.ts";
import {
    chooseModel,
    chooseVariant,
    diagnosticsFor,
    expandFor,
    isDisabled,
    newChain,
    reviewNew,
    expand,
    selectCopies,
    snapshotModels,
    setDisabled,
    setupChain,
    targets,
    validPattern,
    type Guide,
} from "./setup.ts";
import type { ModelEntry, Save, Scope, Settings } from "./types.ts";

export type Dialog = {
    multi?: Guide["multi"];
    select<T extends string>(input: {
        title: string;
        current?: T;
        options: { value: T; title: string; description?: string }[];
    }): Promise<T | undefined>;
    prompt(input: { title: string; value: string; description?: string }): Promise<string | undefined>;
    confirm(input: { title: string; message: string; label?: { confirm: string } }): Promise<boolean | undefined>;
};

type Source = "ui" | "options" | "default";
const sourceLabels: Record<Source, string> = {
    ui: "Saved UI override",
    options: "Plugin options",
    default: "Built-in default",
};
const sourceScopes = ["agents", "providers", "patterns"] as const;

type SourceKey = { scope: "cooldownSeconds" } | { scope: Scope; name: string };

function parseSourceKey(key: string): SourceKey | undefined {
    if (key === "cooldownSeconds") return { scope: "cooldownSeconds" };
    for (const scope of sourceScopes) {
        if (!key.startsWith(scope + ":")) continue;
        const name = key.slice(scope.length + 1);
        if (name) return { scope, name };
    }
}

function configHasKey(settings: Settings, key: string) {
    const parsed = parseSourceKey(key);
    if (!parsed) return false;
    if (parsed.scope === "cooldownSeconds") return true;
    const rules = parsed.scope === "patterns" ? settings.config.patterns : settings.config[parsed.scope];
    return Object.hasOwn(rules ?? {}, parsed.name);
}

function sourceFor(settings: Settings, key: string): Source | undefined {
    const sources = settings.sources;
    if (sources && Object.hasOwn(sources, key)) {
        const source = sources[key];
        if (source === "ui" || source === "options" || source === "default") return source;
    }
    if (settings.legacy) return "ui";
    return sources ? "default" : undefined;
}

function sourceNote(settings: Settings, source: Source) {
    return `${sourceLabels[source]}${settings.legacy ? " · legacy complete snapshot" : ""}`;
}

function isRemovedKey(settings: Settings, key: string) {
    const parsed = parseSourceKey(key);
    if (!parsed || parsed.scope === "cooldownSeconds") return false;
    return (
        sourceFor(settings, key) === "ui" &&
        !!settings.sources &&
        Object.hasOwn(settings.sources, key) &&
        !configHasKey(settings, key)
    );
}

function annotateSource<T extends { value: string; label: string; description?: string }>(
    settings: Settings,
    option: T,
): T {
    const source = sourceFor(settings, option.value);
    if (!source) return option;
    const removed = isRemovedKey(settings, option.value);
    const description = [
        `Source: ${sourceLabels[source]} (${source})${
            settings.legacy ? " · legacy complete snapshot shadowing plugin options" : ""
        }${removed ? " · deleted rule" : ""}`,
        option.description,
    ]
        .filter(Boolean)
        .join("\n");
    return {
        ...option,
        label: `${option.label}${removed ? " · Deleted" : ""} · ${sourceNote(settings, source)}`,
        description,
    };
}

function configKeys(settings: Settings) {
    const keys = ["cooldownSeconds"];
    for (const scope of sourceScopes) {
        for (const name of Object.keys(settings.config[scope] ?? {})) keys.push(`${scope}:${name}`);
    }
    return keys;
}

function overrideKeys(settings: Settings) {
    const keys = new Set<string>();
    for (const [key, source] of Object.entries(settings.sources ?? {})) {
        if (source === "ui" && parseSourceKey(key)) keys.add(key);
    }
    if (settings.legacy) {
        for (const key of configKeys(settings)) {
            if (sourceFor(settings, key) === "ui") keys.add(key);
        }
    }
    return [...keys];
}

function describeKey(settings: Settings, key: string) {
    const parsed = parseSourceKey(key);
    if (!parsed) return key;
    if (parsed.scope === "cooldownSeconds") return `cooldownSeconds · ${settings.config.cooldownSeconds}s`;
    const rules = parsed.scope === "patterns" ? settings.config.patterns : settings.config[parsed.scope];
    const chain = rules && Object.hasOwn(rules, parsed.name) ? rules[parsed.name] : undefined;
    return `${key} · ${chain?.join(" → ") || "removed"}`;
}

function guide(dialog: Dialog): Guide {
    return {
        select: (title, choices, current) =>
            dialog.select({
                title,
                current,
                options: choices.map(({ value, label, description }) => ({ title: label, value, description })),
            }),
        multi: dialog.multi,
        snapshot: (models, limit) => snapshot(dialog, models, limit),
        confirm: (title, message) => dialog.confirm({ title, message, label: { confirm: "Save" } }),
    };
}

export async function configure(
    dialog: Dialog,
    settings: Settings,
    action: "init" | "edit",
    agent?: string,
    target?: string,
) {
    if (action === "init") {
        const result = await setupChain(settings, agent, guide(dialog));
        if (result)
            return {
                input: result.input,
                message: result.count > 1 ? `Saved ${result.count} chains.` : `Saved the chain for ${result.name}.`,
            };
    } else {
        const input = await edit(dialog, settings, agent, target);
        if (input) return { input, message: "Saved." };
    }
}

async function snapshot(dialog: Dialog, remaining: ModelEntry[], limit: number) {
    const pattern = (
        await dialog.prompt({
            title: "Match backups",
            value: "",
            description: "For example */*free or openai/*. Only the models you select now will be saved.",
        })
    )?.trim();
    return pattern ? snapshotModels(guide(dialog), pattern, remaining, limit) : [];
}

async function editChain(
    dialog: Dialog,
    name: string,
    models: ModelEntry[],
    initial: string[],
    disabled: boolean,
    pattern = false,
    canReset = false,
    source?: string,
) {
    const entries = [...initial];
    const picker = guide(dialog);
    const catalog = new Map(models.map((model) => [key(model), model]));
    const variants = new Map<string, Set<string>>();
    for (const model of models) {
        const ref = key(model);
        let supported = variants.get(ref);
        if (!supported) {
            supported = new Set();
            variants.set(ref, supported);
        }
        for (const variant of model.variants) supported.add(variant);
    }
    const remaining = new Map(catalog);
    for (const entry of entries) remaining.delete(key(parseRef(entry)));
    const sourceMatches = pattern ? expand(name, models).length : 0;
    while (true) {
        const options = entries.map((entry, i) => {
            const ref = parseRef(entry);
            const supported = variants.get(key(ref));
            const isAvailable =
                !!supported && (!ref.variant || ref.variant === "default" || supported.has(ref.variant));
            const label = pattern ? `Backup ${i + 1}` : i ? `Backup ${i}` : "Primary";
            return { title: `${label}: ${entry}${isAvailable ? "" : " (unavailable)"}`, value: String(i) };
        });
        if (remaining.size && entries.length < 16) {
            options.push({ title: pattern || entries.length ? "Add backup" : "Choose primary", value: "add" });
            if (pattern || entries.length) options.push({ title: "Add backups by pattern", value: "glob" });
        }
        if (entries.length) options.push({ title: disabled ? "Enable rule" : "Disable rule", value: "toggle" });
        if (canReset) options.push({ title: "Reset override", value: "reset" });
        if (entries.length || initial.length) {
            options.push({ title: entries.length ? "Review changes" : "Delete rule", value: "done" });
        }
        if (!options.length) throw new Error("Connect a chat model before creating a rule.");
        const title = pattern ? `Backups for ${name} · ${sourceMatches} source matches` : `Chain for ${name}`;
        const suffix = (disabled ? " (disabled)" : "") + (source ? ` · ${source}` : "");
        const choice = await dialog.select({ title: title + suffix, options });
        if (choice == null) return;
        if (choice === "reset") return { reset: true as const };
        if (choice === "done") return { entries, disabled };
        if (choice === "toggle") {
            disabled = !disabled;
            continue;
        }
        if (choice === "add") {
            const ref = await chooseModel(
                picker,
                remaining,
                pattern || entries.length ? "Add backup" : "Choose primary",
            );
            if (ref) {
                entries.push(ref);
                remaining.delete(key(parseRef(ref)));
            }
            continue;
        }
        if (choice === "glob") {
            const refs = await snapshot(dialog, [...remaining.values()], 16 - entries.length);
            entries.push(...refs);
            for (const ref of refs) remaining.delete(key(parseRef(ref)));
            continue;
        }
        const i = Number(choice);
        const [ref, variant] = entries[i].split("#");
        const model = catalog.get(ref);
        const actions = [];
        if (model && (model.variants.length || variant)) actions.push({ title: "Change variant", value: "variant" });
        if (i > 0) actions.push({ title: "Move up", value: "up" });
        if (i < entries.length - 1) actions.push({ title: "Move down", value: "down" });
        actions.push({ title: "Remove", value: "remove" });
        const action = await dialog.select({ title: entries[i], options: actions });
        if (action === "variant" && model) {
            const next = await chooseVariant(picker, ref, model.variants, variant);
            if (next) entries[i] = next;
        } else if (action === "remove") {
            entries.splice(i, 1);
            if (model) remaining.set(ref, model);
        } else if (action === "up" || action === "down") {
            entries.splice(i + (action === "up" ? -1 : 1), 0, ...entries.splice(i, 1));
        }
    }
}

async function applyBackups(settings: Settings, picker: Guide, sources: string[]) {
    const source = await picker.select(
        "Copy backups from",
        sources.map((name) => ({
            value: name,
            label: name,
            description: settings.config.agents[name].slice(1).join(" → "),
        })),
    );
    if (!source || !sources.includes(source)) return;
    const rules = await selectCopies(settings, settings.config.agents[source], picker);
    if (!rules) return;
    return (await reviewNew(settings, picker, "agents", rules))?.input;
}

async function edit(dialog: Dialog, settings: Settings, current?: string, target?: string): Promise<Save | undefined> {
    const { revision, models } = settings;
    const config = structuredClone(settings.config);
    const picker = guide(dialog);
    const sources = Object.keys(config.agents).filter(
        (name) => config.agents[name].length > 1 && !isDisabled(config, "agents", name),
    );
    const options = targets(settings, current, true).map((option) => annotateSource(settings, option));
    for (const [pattern, refs] of Object.entries(config.patterns ?? {})) {
        options.push(
            annotateSource(settings, {
                value: `patterns:${pattern}`,
                label: `Pattern: ${pattern}${isDisabled(config, "patterns", pattern) ? " · Disabled" : ""}`,
                description: refs.join(" → "),
            }),
        );
    }
    for (const key of Object.keys(settings.sources ?? {})) {
        const parsed = parseSourceKey(key);
        if (!parsed || parsed.scope === "cooldownSeconds" || options.some((option) => option.value === key)) continue;
        const removed = sourceFor(settings, key) === "ui";
        options.push(
            annotateSource(settings, {
                value: key,
                label:
                    parsed.scope === "patterns"
                        ? `Pattern: ${parsed.name}`
                        : `${parsed.scope === "providers" ? "Provider: " : ""}${parsed.name}${removed ? " · Deleted" : ""}`,
                description: removed ? "No saved rule; a saved UI override removes this rule." : "No saved rule.",
            }),
        );
    }
    options.push({
        value: "pattern",
        label: "New model pattern",
        description: "Match source models like openai/* or */*free",
    });
    if (sources.length) options.push({ value: "apply", label: "Apply backups to multiple agents" });
    options.push(
        annotateSource(settings, {
            value: "cooldownSeconds",
            label: `Cooldown · ${config.cooldownSeconds}s`,
            description: "Applies to all chains",
        }),
    );
    const overrides = overrideKeys(settings);
    if (overrides.length) {
        options.push({
            value: "resetOverrides",
            label: `Reset routing overrides · ${overrides.length}`,
            description: [
                `Remove saved UI overrides so plugin options or built-in defaults apply: ${overrides.join(", ")}.`,
                ...(settings.legacy
                    ? ["Saved settings are a legacy complete snapshot that shadows plugin options."]
                    : []),
            ].join("\n"),
        });
    }

    async function reset(selection: true | string[]): Promise<Save | undefined> {
        const keys = selection === true ? overrides : selection;
        const single = selection === true ? undefined : keys[0];
        const parsed = single ? parseSourceKey(single) : undefined;
        const title =
            selection === true
                ? "Reset all routing overrides?"
                : parsed?.scope === "cooldownSeconds"
                  ? "Reset cooldown override?"
                  : `Reset ${
                        parsed ? `${parsed.scope.slice(0, -1)} ${parsed.name}` : (single ?? keys.join(", "))
                    } override?`;
        const message = [
            selection === true
                ? `Reset all ${keys.length} saved routing override${keys.length === 1 ? "" : "s"}?`
                : `Reset the saved routing override for ${keys.join(", ")}?`,
            "Every reset rule and the shared cooldown will use plugin options or the built-in default instead.",
            ...(keys.length ? [keys.map((key) => `- ${describeKey(settings, key)}`).join("\n")] : []),
            ...(settings.legacy
                ? ["Legacy saved snapshot: it overrides plugin options for every routing setting until reset."]
                : []),
            "Listed providers can receive conversation context and may charge for usage.",
        ].join("\n");
        if (
            !(await dialog.confirm({
                title,
                message,
                label: { confirm: selection === true ? "Reset all overrides" : "Reset override" },
            }))
        )
            return;
        return { revision, config: structuredClone(settings.config), resetOverrides: selection };
    }

    const choice = target
        ? target.includes("/")
            ? "pattern"
            : `agents:${target}`
        : await picker.select("Edit Fallback settings", options);
    if (!choice) return;
    if (!options.some((o) => o.value === choice))
        throw new Error(`Unknown agent: ${target}. Use /fallback edit to choose an agent.`);
    if (choice === "resetOverrides") {
        if (!overrides.length) return;
        const selected = await picker.select("Reset routing overrides", [
            {
                value: "all",
                label: `Reset all routing overrides · ${overrides.length}`,
                description: `Reset every saved routing override: ${overrides.join(", ")}.`,
            },
            ...overrides.map((key) => ({
                value: key,
                label: `Reset ${describeKey(settings, key)}`,
                description: "Use plugin options or the built-in default for this setting instead.",
            })),
        ]);
        if (!selected) return;
        if (selected === "all") return reset(true);
        if (!overrides.includes(selected)) return;
        return reset([selected]);
    }
    if (choice === "apply") return applyBackups(settings, picker, sources);
    let change: string;
    if (choice === "cooldownSeconds") {
        const text = await dialog.prompt({
            title: "Cooldown (1–86400 seconds)",
            value: String(config.cooldownSeconds),
        });
        if (text === undefined) return;
        config.cooldownSeconds = Number(text);
        change = `Cooldown: ${config.cooldownSeconds} seconds`;
    } else {
        const scope = choice.startsWith("agents:")
            ? "agents"
            : choice.startsWith("providers:")
              ? "providers"
              : "patterns";
        const name =
            choice === "pattern"
                ? (target ??
                  (
                      await dialog.prompt({
                          title: "Source model pattern",
                          value: "",
                          description:
                              "Use openai/*, */*free or an exact provider/model. Future matches keep their primary and variant.",
                      })
                  )?.trim())
                : choice.slice(scope.length + 1);
        if (!name) return;
        if (scope === "patterns" && !validPattern(name))
            throw new Error("Use a source like openai/* without a variant.");
        const rules = scope === "patterns" ? (config.patterns ??= {}) : config[scope];
        const sourceKey = `${scope}:${name}`;
        const source = sourceFor(settings, sourceKey);
        const removed = isRemovedKey(settings, sourceKey);
        if (scope !== "patterns" && !Object.hasOwn(rules, name) && !removed)
            return (await newChain(settings, picker, scope, name))?.input;
        const result = await editChain(
            dialog,
            name,
            models,
            rules[name] ?? [],
            isDisabled(config, scope, name),
            scope === "patterns",
            source === "ui",
            source ? sourceNote(settings, source) : undefined,
        );
        if (!result) return;
        if ("reset" in result) return reset([sourceKey]);
        const { entries, disabled } = result;
        if (entries.length) rules[name] = entries;
        else delete rules[name];
        if (scope === "patterns" && !Object.keys(rules).length) delete config.patterns;
        setDisabled(config, scope, name, entries.length > 0 && disabled);
        change = [`${name}: ${entries.join(" → ") || "Remove rule"}`, ...diagnosticsFor(settings, entries)].join("\n");
        if (scope === "patterns" && entries.length) {
            const count = expandFor(settings, name).length;
            change =
                `Dynamic source: ${name} (${count} current matches). New matches are included automatically.\n` +
                `Keep the original model and variant first. Fixed backups:\n${entries.join(" → ")}\n` +
                diagnosticsFor(settings, entries).join("\n");
        }
        if (entries.length && disabled)
            change +=
                scope === "agents" ? "\nDisabled. Provider defaults are also paused for this agent." : "\nDisabled.";
    }
    validate(config);
    if (
        !(await dialog.confirm({
            title: "Save server-wide settings?",
            message: `${change}\nListed providers can receive conversation context and may charge for usage.`,
        }))
    )
        return;
    return { revision, config };
}
