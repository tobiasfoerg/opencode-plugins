import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { configStore } from "../src/lib/config.ts";
import { validate } from "../src/lib/chains.ts";

type Action = { op: "read" | "readFail" | "save"; slot: number };
type Reply = { op: Action["op"]; id: number; value?: number | null; error?: string };
type Event =
    | { type: "reader-start"; id: number }
    | { type: "reader-load"; id: number; value: number }
    | { type: "reader-end"; id: number; ok: boolean }
    | { type: "save-start"; id: number }
    | { type: "save-write"; id: number; value: number }
    | { type: "save-reject"; id: number };
type Snapshot = { log: Event[]; stored: number };

type Storage = Parameters<typeof configStore>[0]["storage"];

function open() {
    const data = new Map<string, Parameters<Storage["set"]>[1]>();
    const log: Event[] = [];
    const storage: Storage = {
        async get(key) {
            return structuredClone(data.get(key));
        },
        async set(key, value) {
            data.set(key, structuredClone(value));
            if (key === "config") {
                const config = value as { cooldownSeconds: number };
                log.push({ type: "save-write", id: config.cooldownSeconds, value: config.cooldownSeconds });
            }
        },
        async remove(key) {
            data.delete(key);
        },
        async scan() {
            throw new Error("Unexpected scan");
        },
    };
    const editor = configStore({ storage, options: {} });
    return { editor, log, data, next: 1, revision: "" };
}

type App = Awaited<ReturnType<typeof open>>;

const readers = host<App, Action, Reply, Snapshot>({
    async open() {
        const app = open();
        app.revision = (await app.editor.readConfig()).revision;
        return app;
    },
    async act(app, action) {
        if (action.op === "save") {
            const id = app.next++;
            app.log.push({ type: "save-start", id });
            try {
                const config = { ...validate({}), cooldownSeconds: id };
                await app.editor.saveConfig({ revision: app.revision, config });
                app.revision = (await app.editor.readConfig()).revision;
                return { op: "save", id, value: id };
            } catch (error) {
                app.log.push({ type: "save-reject", id });
                return { op: "save", id, value: null, error: error instanceof Error ? error.message : "failed" };
            }
        }
        const id = app.next++;
        const fail = action.op === "readFail";
        app.log.push({ type: "reader-start", id });
        try {
            const value = await app.editor.withConfig(async (config) => {
                app.log.push({ type: "reader-load", id, value: config.cooldownSeconds });
                for (let i = 0; i < 8; i++) await Promise.resolve();
                app.log.push({ type: "reader-end", id, ok: !fail });
                if (fail) throw new Error("reader failed");
                return config.cooldownSeconds;
            });
            return { op: "read", id, value };
        } catch (error) {
            return { op: "readFail", id, error: error instanceof Error ? error.message : "failed" };
        }
    },
    observe(app) {
        const stored = app.data.get("config") as { cooldownSeconds?: number } | undefined;
        return {
            log: app.log.map((event) => ({ ...event })),
            stored: stored?.cooldownSeconds ?? 600,
        };
    },
});

export default test<Action, undefined, { readers: typeof readers }>({
    id: "fallback-config-readers",
    hosts: { readers },
    maxSteps: 8,
    concurrency: 2,
    choices: () => [
        choice<Action>({ op: "read", slot: 0 }),
        choice<Action>({ op: "read", slot: 1 }),
        choice<Action>({ op: "save", slot: 0 }),
        choice<Action>({ op: "save", slot: 1 }),
        choice<Action>({ op: "readFail", slot: 0 }),
    ],
    act(w, action) {
        w.hosts.readers.send(action);
    },
    check(w) {
        const { log, stored } = w.snapshots.readers;
        const index = (event: Event) => log.indexOf(event);
        for (const start of log.filter((event) => event.type === "save-start")) {
            const write = log.find((event) => event.type === "save-write" && event.id === start.id);
            if (!write) continue;
            const started = index(start);
            const written = index(write);
            for (const reader of log.filter((event) => event.type === "reader-start")) {
                const invoked = index(reader);
                const load = log.find((event) => event.type === "reader-load" && event.id === reader.id);
                const end = log.find((event) => event.type === "reader-end" && event.id === reader.id);
                if (invoked < started) {
                    expect(end !== undefined && index(end) < written, "save-waits-for-active-readers").toEqual(true);
                }
                if (invoked > started) {
                    expect(load !== undefined && index(load) > written, "reader-waits-for-prior-write").toEqual(true);
                }
            }
        }
        let latest = 600;
        for (const event of log) {
            if (event.type === "save-write") latest = event.value;
            if (event.type === "reader-load") expect(event.value, "reader-sees-latest-write").toEqual(latest);
        }
        const writes = log.filter((event) => event.type === "save-write");
        expect(stored, "stored-value-matches-last-write").toEqual(
            writes.length ? writes[writes.length - 1].value : 600,
        );
    },
});
