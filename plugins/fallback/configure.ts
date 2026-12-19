import { available, parseRef, validate } from "./chains.ts";
import { applicablePattern, expand, validPattern } from "./gui/patterns.ts";
import { diagnostics, isDisabled, setDisabled } from "./gui/rules.ts";
import type { Config, Scope, Settings, Save } from "./types.ts";

type Change = {
    action: "set" | "enable" | "disable" | "delete";
    scope: Scope;
    name: string;
    models?: string[];
};

const owns = (object: object, key: PropertyKey) => Object.hasOwn(object, key);
const MAX_CHANGES = 32;

function exact(value: unknown, settings: Settings): string {
    const ref = parseRef(value);
    if (!available(settings.models, ref)) throw new Error(`Unavailable model: ${String(value)}`);
    return String(value);
}

function modelList(values: unknown, settings: Settings, firstExact: boolean): string[] {
    if (!Array.isArray(values) || values.length < 1 || values.length > 16) {
        throw new Error("Choose between 1 and 16 models.");
    }
    const result: string[] = [];
    for (let index = 0; index < values.length; index++) {
        const value = values[index];
        if (typeof value !== "string") throw new Error("Models must be exact refs or valid source patterns.");
        if (!(index === 0 && firstExact) && value.includes("*") && validPattern(value)) {
            const matches = expand(value, settings.models);
            if (!matches.length) throw new Error(`No available models match ${value}.`);
            result.push(...matches);
        } else {
            result.push(exact(value, settings));
        }
    }
    if (new Set(result.map((ref) => ref.split("#", 1)[0])).size !== result.length) {
        throw new Error("Choose each model only once, even across variants or patterns.");
    }
    if (result.length > 16) throw new Error("Choose no more than 16 expanded models.");
    return result;
}

function targetExists(settings: Settings, scope: Scope, name: string): boolean {
    if (scope === "patterns") return validPattern(name);
    if (scope === "agents") {
        return settings.agents.includes(name) || owns(settings.config.agents, name);
    }
    return settings.models.some((model) => model.providerID === name) || owns(settings.config.providers, name);
}

function validateChange(value: unknown, settings: Settings): Change {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Each change must be an object.");
    const change = value as Record<string, unknown>;
    if (Object.keys(change).some((key) => !["action", "scope", "name", "models"].includes(key))) {
        throw new Error("Unknown change fields are not allowed.");
    }
    if (
        typeof change.action !== "string" ||
        !["set", "enable", "disable", "delete"].includes(change.action) ||
        typeof change.scope !== "string" ||
        !["agents", "providers", "patterns"].includes(change.scope) ||
        typeof change.name !== "string" ||
        !change.name.length ||
        change.name.length > 256
    ) {
        throw new Error("Invalid configure change.");
    }
    const action = change.action as Change["action"];
    const scope = change.scope as Scope;
    if (!targetExists(settings, scope, change.name)) throw new Error(`Unknown ${scope} target: ${change.name}`);
    if (action === "set") {
        if (!Array.isArray(change.models)) throw new Error("Set changes require models.");
        return { action, scope, name: change.name, models: change.models as string[] };
    }
    if (change.models !== undefined) throw new Error(`${action} changes cannot include models.`);
    return { action, scope, name: change.name };
}

export function buildDraft(settings: Settings, input: unknown): { input: Save; summary: string } {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected configure changes.");
    const request = input as Record<string, unknown>;
    if (
        Object.keys(request).some((key) => !["changes", "cooldownSeconds"].includes(key)) ||
        !Array.isArray(request.changes) ||
        request.changes.length > MAX_CHANGES
    ) {
        throw new Error(`Expected up to ${MAX_CHANGES} changes and an optional cooldown.`);
    }
    const changes = request.changes.map((change) => validateChange(change, settings));
    if (new Set(changes.map(({ scope, name }) => `${scope}\0${name}`)).size !== changes.length) {
        throw new Error("A target may be changed only once per batch.");
    }
    if (!changes.length && request.cooldownSeconds === undefined) throw new Error("Add a change or set the cooldown.");

    const config: Config = structuredClone(settings.config);
    for (const change of changes) {
        const { action, scope, name } = change;
        const rules = scope === "patterns" ? (config.patterns ??= {}) : config[scope];
        if (action === "set") {
            rules[name] = modelList(change.models, settings, scope !== "patterns");
        } else {
            if (!owns(rules, name)) throw new Error(`No ${scope} rule exists for ${name}.`);
            if (action === "delete") delete rules[name];
            setDisabled(config, scope, name, action === "disable");
        }
    }
    const summary: string[] = [];
    if (request.cooldownSeconds !== undefined) {
        if (
            typeof request.cooldownSeconds !== "number" ||
            !Number.isInteger(request.cooldownSeconds) ||
            request.cooldownSeconds < 1 ||
            request.cooldownSeconds > 86400
        ) {
            throw new Error("Cooldown must be a whole number between 1 and 86400 seconds.");
        }
        summary.push(`Cooldown: ${config.cooldownSeconds}s → ${request.cooldownSeconds}s`);
        config.cooldownSeconds = request.cooldownSeconds;
    }
    const validated = validate(config);
    for (const { scope, name } of changes) {
        const describe = (state: Config) => {
            const list = state[scope]?.[name];
            return list
                ? `${isDisabled(state, scope, name) ? "disabled" : "enabled"} · ${list.join(" → ")}`
                : "no rule";
        };
        const title =
            scope === "patterns"
                ? `Dynamic source ${name} · backups only`
                : `${scope === "agents" ? "Agent" : "Provider"} ${name}`;
        const lines = [title, `Before: ${describe(settings.config)}`, `After: ${describe(validated)}`];
        if (scope === "agents" && validated.agents[name]) {
            const primary = settings.agentModels?.[name];
            const provider = primary?.split("/", 1)[0];
            const pattern = primary && applicablePattern(validated, primary);
            if (pattern) lines.push(`Override warning: takes precedence over dynamic source ${pattern}.`);
            else if (provider && validated.providers[provider])
                lines.push(`Override warning: takes precedence over provider ${provider}.`);
        }
        lines.push(...diagnostics(validated[scope]?.[name] ?? [], settings.models));
        summary.push(lines.join("\n"));
    }
    return { input: { revision: settings.revision, config: validated }, summary: summary.join("\n\n") };
}
