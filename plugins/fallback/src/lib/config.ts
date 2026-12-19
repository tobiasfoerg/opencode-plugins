import { createHash } from "node:crypto";
import type { Plugin } from "@opencode/plugin";
import { validate } from "./chains.ts";
import type { Config, Save } from "./types.ts";

// Locations share the plugin's key space. Serialize edits across instances
// in this runtime because storage.get/set don't offer compare-and-swap.
let writes = Promise.resolve();
let idle = writes;

export function configStore({ storage, options }: Pick<Plugin.Context, "storage" | "options">) {
    async function readConfig(): Promise<Save> {
        const saved = await storage.get("config");
        const config = validate(saved === undefined ? options : saved);
        const revision = createHash("sha256").update(JSON.stringify(config)).digest("hex");
        return { config, revision };
    }

    // Retries in different sessions can run together. Each waits for earlier
    // saves; the next save waits for all their model switches and route writes.
    function withConfig<T>(apply: (config: Config) => Promise<T>) {
        const work = writes.then(readConfig).then(({ config }) => apply(config));
        idle = Promise.allSettled([idle, work]).then(() => {});
        return work;
    }

    function saveConfig({ revision, config }: Save) {
        const write = idle.then(async () => {
            if ((await readConfig()).revision !== revision) {
                throw new Error("Settings changed on the server. Reload before saving.");
            }
            await storage.set("config", validate(config));
        });
        writes = write.catch(() => {});
        idle = writes;
        return write;
    }

    return { readConfig, saveConfig, withConfig };
}
