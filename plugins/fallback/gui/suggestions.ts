import type { Settings } from "../types.ts";
import { applicablePattern } from "./patterns.ts";

const maintenance = new Set(["compaction", "summary", "title"]);
const base = (ref: string) => ref.split("#", 1)[0];
export const isFree = (ref: string) => /[:-]free$/iu.test(base(ref));
const provider = (ref: string) => ref.split("/", 1)[0];

export function validRef(ref: string, models: Settings["models"]): boolean {
    const match = /^([^/#*\s]+)\/([^#*\s]+)(?:#([^/#*\s]+))?$/u.exec(ref);
    if (!match) return false;
    const model = models.find((entry) => entry.providerID === match[1] && entry.id === match[2]);
    return !!model && (!match[3] || match[3] === "default" || model.variants.includes(match[3]));
}

export function visibleAgents(settings: Settings): string[] {
    const hidden = new Set(settings.hiddenAgents);
    return settings.agents.filter((agent) => !hidden.has(agent) && !maintenance.has(agent));
}

export function suggestions(settings: Settings): {
    name: string;
    primary: string;
    backups: string[];
    reason: string;
}[] {
    const { config, models, agentModels = {} } = settings;
    const candidates: { ref: string; reason: string; source?: string }[] = [];
    for (const scope of ["agents", "providers"] as const) {
        for (const [name, chain] of Object.entries(config[scope])) {
            if (config.disabled?.[scope].includes(name)) continue;
            for (const ref of chain.slice(1)) {
                candidates.push({ ref, reason: `Backup used by ${name}`, source: base(chain[0]) });
            }
        }
    }
    for (const agent of visibleAgents(settings)) {
        const ref = agentModels[agent];
        if (ref && !config.disabled?.agents.includes(agent)) candidates.push({ ref, reason: `Primary for ${agent}` });
    }
    for (const { providerID, id } of models) {
        const ref = `${providerID}/${id}`;
        candidates.push({ ref, reason: isFree(ref) ? "Labeled free in the catalog" : "Available in the catalog" });
    }

    return visibleAgents(settings).flatMap((name) => {
        const primary = agentModels[name];
        if (
            !primary ||
            !validRef(primary, models) ||
            Object.hasOwn(config.agents, name) ||
            applicablePattern(config, primary) ||
            Object.hasOwn(config.providers, provider(primary))
        )
            return [];
        const valid = candidates.filter(
            ({ ref }) => base(ref) !== base(primary) && (!isFree(primary) || isFree(ref)) && validRef(ref, models),
        );
        const cross = valid.filter(({ ref }) => provider(ref) !== provider(primary));
        const pool = cross.length ? cross : valid;
        const best = pool.find((entry) => entry.source === base(primary)) || pool[0];
        const reason = best
            ? `${best.reason} · ${cross.length ? "different provider" : "same provider"}`
            : "No eligible backup is currently available.";
        return [{ name, primary, backups: best ? [best.ref] : [], reason }];
    });
}
