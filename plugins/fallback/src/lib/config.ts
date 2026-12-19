import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { validate } from "./chains.ts";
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

function snapshot(config: Config): Save {
    const revision = createHash("sha256").update(JSON.stringify(config)).digest("hex");
    return { config, revision };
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
    async function load(): Promise<Save> {
        const saved = await storage.get("config");
        return snapshot(validate(saved === undefined ? options : saved));
    }
    const readConfig = () => writes.then(load);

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
        return withReader(async () => apply((await load()).config));
    }

    function saveConfig({ revision, config }: Save) {
        const prior = writes;
        // Snapshot synchronously: later readers must wait for this write,
        // so including them in its own barrier would deadlock.
        const barrier = Promise.allSettled([prior, ...readers]);
        const write = (async () => {
            // The SDK cannot cancel or fence a late switchModel mutation.
            // Keep the reader barrier intact if it stalls: fail
            // closed after a bounded wait, without dropping active readers.
            await bounded(barrier, timeoutMs);
            if ((await load()).revision !== revision) {
                throw new Error("Settings changed on the server. Reload before saving.");
            }
            const committed = snapshot(validate(config));
            await storage.set("config", committed.config);
            generation++;
            return committed;
        })();
        writes = Promise.allSettled([prior, write]).then(() => {});
        return write;
    }

    return { readConfig, saveConfig, withConfig, withReader };
}
