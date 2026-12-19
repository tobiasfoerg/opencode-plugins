import type { ModelEntry } from "./types.ts";

export function sameCatalog(previous: readonly ModelEntry[], next: readonly ModelEntry[]) {
    if (previous === next) return true;
    if (previous.length !== next.length) return false;
    for (let index = 0; index < previous.length; index++) {
        const a = previous[index];
        const b = next[index];
        if (a.providerID !== b.providerID || a.id !== b.id || a.variants.length !== b.variants.length) return false;
        for (let variant = 0; variant < a.variants.length; variant++) {
            if (a.variants[variant] !== b.variants[variant]) return false;
        }
    }
    return true;
}

type Completed = { epoch: number; models: ModelEntry[] };
type Inflight = { epoch: number; promise: Promise<ModelEntry[]> };

// Share concurrent catalog loads without caching them past their generation.
// Invalidation detaches an in-flight load so a save or model/plugin update
// never joins (or is overwritten by) a load started before it. A lookup that
// itself re-enters the plugin (for example through an injected catalog hook)
// must start its own load instead of waiting on the load that is blocked on it.
export function createServerCatalog(load: () => Promise<ModelEntry[]>, nested?: () => boolean) {
    let epoch = 0;
    let inflight: Inflight | undefined;
    let completed: Completed | undefined;

    function refresh() {
        const requested = epoch;
        if (!nested?.() && inflight?.epoch === requested) return inflight.promise;
        const entry: Inflight = { epoch: requested, promise: load() };
        inflight = entry;
        void entry.promise.then(
            (models) => {
                if (inflight !== entry) return;
                inflight = undefined;
                if (epoch === requested) completed = { epoch: requested, models };
            },
            () => {
                if (inflight === entry) inflight = undefined;
            },
        );
        return entry.promise;
    }

    function recover() {
        return completed?.epoch === epoch ? completed.models : undefined;
    }

    function invalidate() {
        epoch += 1;
    }

    return {
        get epoch() {
            return epoch;
        },
        invalidate,
        refresh,
        recover,
    };
}
