import type { ModelEntry } from "./types.ts";

// Build a fresh snapshot for callers that need exact ref lookups. Duplicate
// catalog entries keep the first match, matching the previous linear lookups.
export function modelIndex(models: readonly ModelEntry[]): ReadonlyMap<string, ModelEntry> {
    const index = new Map<string, ModelEntry>();
    for (const model of models) {
        const key = `${model.providerID}/${model.id}`;
        if (!index.has(key)) index.set(key, model);
    }
    return index;
}
