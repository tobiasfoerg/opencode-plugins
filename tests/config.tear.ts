import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { configStore } from "../plugins/fallback/src/lib/config.ts";
import type { Save } from "../plugins/fallback/src/lib/types.ts";

type Storage = Parameters<typeof configStore>[0]["storage"];
type Action = { op: "save" | "stale"; editor: number };
type State = { round: number; fresh: boolean; winners: number; expected: number };

async function open() {
    const data = new Map<string, Parameters<Storage["set"]>[1]>();
    const storage: Storage = {
        async get(key) {
            return data.get(key);
        },
        async set(key, value) {
            data.set(key, value);
        },
        async remove(key) {
            data.delete(key);
        },
        async scan() {
            throw new Error("Unexpected scan");
        },
    };
    const editors = [0, 1].map(() => configStore({ storage, options: {} }));
    return { editors, initial: await editors[0].readConfig(), next: 1 };
}

const settings = host<Awaited<ReturnType<typeof open>>, Action, number | null, Save>({
    open,
    async act(app, action) {
        const editor = app.editors[action.editor];
        const cooldownSeconds = app.next++;
        const draft = action.op === "stale" ? app.initial : await editor.readConfig();
        try {
            await editor.saveConfig({ ...draft, config: { ...draft.config, cooldownSeconds } });
            return cooldownSeconds;
        } catch (error) {
            if (error instanceof Error && error.message.includes("Reload before saving")) return null;
            throw error;
        }
    },
    observe: (app) => app.editors[0].readConfig(),
});

export default test<Action, State, { settings: typeof settings }>({
    id: "fallback-settings",
    maxSteps: 10,
    concurrency: 2,
    hosts: { settings },
    state: () => ({ round: -1, fresh: false, winners: 0, expected: 600 }),
    choices(w) {
        const actions = [0, 1].map((editor) => choice<Action>({ op: "save", editor }));
        if (w.snapshots.settings.config.cooldownSeconds !== 600) {
            actions.push(choice<Action>({ op: "stale", editor: 1 }));
        }
        return actions;
    },
    act(w, action) {
        if (w.state.round !== w.step) {
            w.state.round = w.step;
            w.state.winners = 0;
            w.state.fresh = false;
        }
        if (action.op === "save") w.state.fresh = true;
        w.hosts.settings.send(action);
    },
    reply(w, sent, result) {
        if (sent.action.op === "stale") expect(result, "stale-rejected").toEqual(null);
        if (typeof result === "number") {
            w.state.winners++;
            w.state.expected = result;
        }
    },
    check(w) {
        expect(w.state.winners, "one-winner-per-revision").toEqual(w.state.fresh ? 1 : 0);
        expect(w.snapshots.settings.config.cooldownSeconds, "winner-persisted").toEqual(w.state.expected);
    },
});
