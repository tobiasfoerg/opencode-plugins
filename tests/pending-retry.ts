import { openServer, paths } from "./plugin-host.ts";

// Start with an outstanding request on the first automatic backup.
export async function pending() {
    const data = new (class extends Map<string, unknown> {
        onRead?: () => void;
        rejectWrite = false;
        get(key: string) {
            if (key === "route/s" && this.onRead) {
                const change = this.onRead;
                delete this.onRead;
                change();
            }
            return super.get(key);
        }
        set(key: string, value: unknown) {
            // Interrupt the final write, after the session pin has changed.
            if (key === "route/s" && this.rejectWrite && value && typeof value === "object" && !("pending" in value)) {
                this.rejectWrite = false;
                throw new Error("Injected route storage failure");
            }
            return super.set(key, value);
        }
    })();
    const app = await openServer(data);
    const initial = await app.prompt("s", "general");
    if (!initial || !(await app.fail(initial))) throw new Error("Missing first retry");
    const backup = await app.request("s");
    async function revoke(disable: boolean) {
        const draft = structuredClone(await app.rpc.read());
        if ("error" in draft) throw new Error(draft.error);
        if (disable) draft.config.disabled = { agents: ["general"], providers: [] };
        else draft.config.agents.general = paths.general.slice(0, 2);
        const saved = await app.rpc.save({ revision: draft.revision, config: draft.config });
        if ("error" in saved) throw new Error(saved.error);
    }
    return { app, data, backup, revoke };
}
export type Pending = Awaited<ReturnType<typeof pending>>;
