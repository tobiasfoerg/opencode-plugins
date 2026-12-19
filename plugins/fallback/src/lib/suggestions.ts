import type { ModelEntry, Settings } from "./types.ts";
import { modelIndex } from "./catalog-index.ts";
import { applicablePattern } from "./patterns.ts";

const maintenance = new Set(["compaction", "summary", "title"]);
const base = (ref: string) => ref.split("#", 1)[0];
export const isFree = (ref: string) => /[:-]free$/iu.test(base(ref));
const provider = (ref: string) => ref.split("/", 1)[0];

export function validRef(ref: string, models: Settings["models"], index?: ReadonlyMap<string, ModelEntry>): boolean {
    const match = /^([^/#*\s]+)\/([^#*\s]+)(?:#([^/#*\s]+))?$/u.exec(ref);
    if (!match) return false;
    const model = index
        ? index.get(`${match[1]}/${match[2]}`)
        : models.find((entry) => entry.providerID === match[1] && entry.id === match[2]);
    return !!model && (!match[3] || match[3] === "default" || model.variants.includes(match[3]));
}

export function visibleAgents(settings: Settings): string[] {
    const hidden = new Set(settings.hiddenAgents);
    return settings.agents.filter((agent) => !hidden.has(agent) && !maintenance.has(agent));
}

type Candidate = {
    ref: string;
    reason: string;
    source?: string;
    base: string;
    provider: string;
    free: boolean;
    valid: boolean;
};

function candidate(
    ref: string,
    reason: string,
    source: string | undefined,
    models: Settings["models"],
    index: ReadonlyMap<string, ModelEntry>,
): Candidate {
    return {
        ref,
        reason,
        ...(source === undefined ? {} : { source }),
        base: base(ref),
        provider: provider(ref),
        free: isFree(ref),
        valid: validRef(ref, models, index),
    };
}

export function suggestions(settings: Settings): {
    name: string;
    primary: string;
    backups: string[];
    reason: string;
}[] {
    const { config, models, agentModels = {} } = settings;
    const index = modelIndex(models);
    const visible = visibleAgents(settings);
    const candidates: Candidate[] = [];
    for (const scope of ["agents", "providers"] as const) {
        for (const [name, chain] of Object.entries(config[scope])) {
            if (config.disabled?.[scope].includes(name)) continue;
            for (const ref of chain.slice(1)) {
                candidates.push(candidate(ref, `Backup used by ${name}`, base(chain[0]), models, index));
            }
        }
    }
    for (const agent of visible) {
        const ref = agentModels[agent];
        if (ref && !config.disabled?.agents.includes(agent)) {
            candidates.push(candidate(ref, `Primary for ${agent}`, undefined, models, index));
        }
    }
    for (const { providerID, id } of models) {
        const ref = `${providerID}/${id}`;
        candidates.push(
            candidate(
                ref,
                isFree(ref) ? "Labeled free in the catalog" : "Available in the catalog",
                undefined,
                models,
                index,
            ),
        );
    }

    return visible.flatMap((name) => {
        const primary = agentModels[name];
        if (
            !primary ||
            !validRef(primary, models, index) ||
            Object.hasOwn(config.agents, name) ||
            applicablePattern(config, primary) ||
            Object.hasOwn(config.providers, provider(primary))
        )
            return [];
        const primaryBase = base(primary);
        const primaryProvider = provider(primary);
        const primaryFree = isFree(primary);
        let best: Candidate | undefined;
        let bestRank = -1;
        for (const entry of candidates) {
            if (!entry.valid || entry.base === primaryBase || (primaryFree && !entry.free)) continue;
            // Prefer a different provider, then a known backup for this primary.
            // Equal ranks keep the original candidate order.
            const rank = (entry.provider !== primaryProvider ? 2 : 0) + (entry.source === primaryBase ? 1 : 0);
            if (rank <= bestRank) continue;
            best = entry;
            bestRank = rank;
            if (rank === 3) break;
        }
        const reason = best
            ? `${best.reason} · ${best.provider !== primaryProvider ? "different provider" : "same provider"}`
            : "No eligible backup is currently available.";
        return [{ name, primary, backups: best ? [best.ref] : [], reason }];
    });
}
