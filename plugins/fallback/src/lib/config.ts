import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { validate } from "./chains.ts";
import { loadConfig, saveConfig as writeConfig, type ResolvedConfig } from "./overrides.ts";
import type { Config, Save } from "./types.ts";

export const SAVE_BARRIER_TIMEOUT_MS = 5_000;
export const SAVE_BARRIER_TIMEOUT_MESSAGE =
    "Another fallback operation is still running, such as a model switch. Settings were not saved. Try again once it finishes.";

// Locations share the plugin's key space. Serialize edits across instances
// in this runtime because storage.get/set don't offer compare-and-swap.
let writes = Promise.resolve();
let generation = 0;
export const configGeneration = () => generation;
const readers = new Set<Promise<unknown>>();

function snapshot(resolved: ResolvedConfig): Save {
    const revision = createHash("sha256").update(resolved.fingerprint).digest("hex");
    return {
        config: resolved.config,
        revision,
        sources: resolved.sources,
        legacy: resolved.legacy,
    };
}

async function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error(SAVE_BARRIER_TIMEOUT_MESSAGE)), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export function configStore(
    { storage, options }: Pick<Plugin.Context, "storage" | "options">,
    timeoutMs = SAVE_BARRIER_TIMEOUT_MS,
) {
    async function load() {
        const saved = await storage.get("config");
        const loaded = loadConfig(options, saved);
        return { save: snapshot(loaded.resolved), loaded };
    }
    const readConfig = () => writes.then(async () => (await load()).save);

    // Retries in different sessions can run together. Each reader waits for
    // earlier saves; a save waits for readers active before it, then writes.
    function withReader<T>(apply: () => Promise<T>) {
        const work = writes.then(apply);
        readers.add(work);
        const done = () => readers.delete(work);
        void work.then(done, done);
        return work;
    }

    function withConfig<T>(apply: (config: Config) => Promise<T>) {
        return withReader(async () => apply((await load()).save.config));
    }

    function saveConfig(input: Save) {
        const prior = writes;
        // Snapshot synchronously: later readers must wait for this write,
        // so including them in its own barrier would deadlock.
        const barrier = Promise.allSettled([prior, ...readers]);
        const write = (async () => {
            // The SDK cannot cancel or fence a late switchModel mutation.
            // Keep the reader barrier intact if it stalls: fail
            // closed after a bounded wait, without dropping active readers.
            await bounded(barrier, timeoutMs);
            const current = await load();
            if (current.save.revision !== input.revision) {
                throw new Error("Settings changed on the server. Reload before saving.");
            }
            const config = validate(input.config);
            const saved = writeConfig(current.loaded, config, input.resetOverrides);
            const committed = snapshot(saved.resolved);
            await storage.set("config", saved.stored);
            generation++;
            return committed;
        })();
        writes = Promise.allSettled([prior, write]).then(() => {});
        return write;
    }

    return { readConfig, saveConfig, withConfig, withReader };
}
