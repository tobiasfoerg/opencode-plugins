import plugin from "../src/server.ts";
import { parseRef } from "../src/lib/chains.ts";
import type { ModelRef, Result, Save, Settings, Status } from "../src/lib/types.ts";

const go = "opencode-go/deepseek-v4.1-flash";
const free = "opencode/deepseek-v4.1-flash-free";
const sol = "openai/gpt-6.2-sol";
const named = {
    general: [`${go}#high`, `${free}#high`, sol],
    explore: [`${go}#low`, `${free}#low`, sol],
    simple: [`${go}#low`, "opencode/muse-ember-1.1-free#high", sol],
};
export const base = "opencode/base#low";
export const paths = {
    ...named,
    otherGo: ["opencode-go/new#low", sol],
    otherFree: ["opencode/new#high", sol],
};
export type Agent = keyof typeof paths;
type Session = {
    agent: Agent;
    model?: ModelRef;
    parentID?: string;
    fork?: unknown;
    location?: unknown;
    projectID?: string;
};
export type Synthetic = {
    id?: string;
    sessionID: string;
    type?: string;
    resume?: boolean;
    text: string;
    description?: string;
};
type RouteRPC = {
    read(): Promise<Result<Settings>>;
    save(input: Save): Promise<Result<Settings>>;
    status(input: { sessionID: string }): Promise<Status>;
    reset(input: { sessionID: string }): Promise<Result<Status>>;
};
type Request = { sessionID: string; agent: Agent; model: ModelRef };
export function unwrap<T extends object>(result: Result<T>): T {
    if ("error" in result) throw new Error(result.error);
    return result;
}
type RetryError = {
    status?: number | string;
    type?: string;
    code?: string | number;
    message?: string;
    response?: { body: string };
    [key: string]: unknown;
};
type Retry = Request & {
    error: RetryError;
    decision: { retry: false } | { retry: true; delay: number };
};
type Hooks = {
    prompt(input: { sessionID: string; messageID?: string }): Promise<void>;
    "model.request"(input: Request & { kind: "primary" }): Promise<void>;
    retry(input: Retry): Promise<void>;
};

// Supply the OpenCode boundary in memory. All route state, hook decisions,
// model overrides and status reports come from the server plugin itself.
export async function openServer(data = new Map<string, unknown>()) {
    const sessions: Record<string, Session> = {};
    const agents = new Map<string, { id: string; model: ModelRef }>();
    let transform: ((editor: object) => void) | undefined;
    function reload() {
        // OpenCode replays transforms from the original agent definitions.
        for (const [id, refs] of Object.entries(paths)) {
            agents.set(id, { id, model: parseRef(id in named ? base : refs[0]) });
        }
        transform?.({
            get: (id: string) => agents.get(id),
            update: (id: string, edit: (agent: { model: ModelRef }) => void) => edit(agents.get(id)!),
        });
    }
    reload();
    const models = [...new Set([base, ...Object.values(paths).flat()].map((ref) => ref.split("#")[0]))].map((ref) => ({
        ...parseRef(ref),
        variants: ["low", "high"],
    }));
    const hooks = {} as Hooks;
    const before: {
        agent?: () => void;
        list?: () => Promise<void>;
        reload?: () => Promise<void>;
        switchModel?: (sessionID: string) => Promise<void>;
        confirmation?: (publish: () => Promise<void>) => void;
    } = {};
    const changes = new TransformStream();
    const writer = changes.writable.getWriter();
    const routeEvents = new TransformStream();
    const routeWriter = routeEvents.writable.getWriter();
    const messages: Synthetic[] = [];
    const messageIDs = new Set<string>();
    let eventCounter = 0;
    let promptCounter = 0;
    async function pin(sessionID: string, model: ModelRef) {
        const previous = sessions[sessionID].model;
        sessions[sessionID].model = model;
        const publish = () => writer.write({ type: "session.model.selected", data: { sessionID, model, previous } });
        if (before.confirmation) before.confirmation(publish);
        else await publish();
    }
    let rpc!: RouteRPC;
    type CommandEntry = {
        name: string;
        description?: string;
        execute(input: { sessionID: string; prompt: { text: string } }): unknown;
    };
    let commands: CommandEntry[] = [];
    const close = await plugin.setup({
        options: {
            agents: structuredClone(named),
            patterns: { "opencode-go/*": [sol], "opencode/*": [sol] },
            cooldownSeconds: 600,
        },
        storage: {
            async get(key: string) {
                return structuredClone(data.get(key));
            },
            async set(key: string, value: unknown) {
                data.set(key, structuredClone(value));
            },
            async remove(key: string) {
                data.delete(key);
            },
        },
        model: {
            async list() {
                // A concurrent save lists models too. Only delay the first read.
                const work = before.list;
                delete before.list;
                if (work) await work();
                return { data: models };
            },
            async default() {
                return { data: parseRef(base) };
            },
        },
        agent: {
            async get({ agentID }: { agentID: string }) {
                before.agent?.();
                return { data: agents.get(agentID) };
            },
            async list() {
                return { data: [...agents.values()] };
            },
            async transform(apply: typeof transform) {
                transform = apply;
                reload();
            },
            async reload() {
                if (before.reload) await before.reload();
                reload();
            },
        },
        session: {
            async hook<K extends keyof Hooks>(key: K, handler: Hooks[K]) {
                hooks[key] = handler;
            },
            async get({ sessionID }: { sessionID: string }) {
                const session = sessions[sessionID];
                if (!session) throw new Error("Session not found");
                return { ...session, id: sessionID };
            },
            async switchModel({ sessionID, model }: { sessionID: string; model: ModelRef }) {
                if (before.switchModel) await before.switchModel(sessionID);
                await pin(sessionID, model);
            },
            async synthetic(input: Synthetic) {
                if (input.id) {
                    if (messageIDs.has(input.id)) return structuredClone(messages.find((item) => item.id === input.id));
                    messageIDs.add(input.id);
                }
                const stored = { ...structuredClone(input), type: "synthetic" };
                messages.push(stored);
                return stored;
            },
        },
        rpc: {
            async register(_: unknown, methods: typeof rpc) {
                rpc = methods;
                return { events: { async emit() {} } };
            },
        },
        event: {
            subscribe({ signal, types }: { signal: AbortSignal; types: string[] }) {
                if (types.includes("session.model.selected")) {
                    signal.addEventListener(
                        "abort",
                        () => {
                            void writer.close().catch(() => {});
                        },
                        { once: true },
                    );
                    return changes.readable;
                }
                if (!types.includes("session.step.started")) return [];
                signal.addEventListener(
                    "abort",
                    () => {
                        void routeWriter.close().catch(() => {});
                    },
                    { once: true },
                );
                return routeEvents.readable;
            },
        },
        command: {
            async transform(fn: (editor: { add(entry: CommandEntry): void }) => void) {
                const entries: CommandEntry[] = [];
                fn({
                    add(entry) {
                        entries.push(entry);
                    },
                });
                commands = entries;
            },
        },
        tool: { async transform() {} },
    } as unknown as Parameters<typeof plugin.setup>[0]);
    async function dispose() {
        if (typeof close === "function") await close();
    }
    function activate(sessionID: string, agent: Agent) {
        (sessions[sessionID] ??= { agent }).agent = agent;
    }
    async function reset(sessionID: string, agent: Agent) {
        activate(sessionID, agent);
        const result = await rpc.reset({ sessionID });
        if ("error" in result) throw new Error(result.error);
    }
    async function prompt(sessionID: string, agent: Agent, messageID = `msg_prompt_${++promptCounter}`) {
        activate(sessionID, agent);
        try {
            await hooks.prompt({ sessionID, messageID });
        } catch (error) {
            if (error instanceof Error && error.message.includes("cooling down")) return null;
            throw error;
        }
        return request(sessionID);
    }
    async function emit(type: string, data: Record<string, unknown>) {
        eventCounter++;
        await routeWriter.write({
            id: typeof data.id === "string" ? data.id : `evt_${eventCounter}`,
            type,
            created: Date.now(),
            data,
        });
        await new Promise((resolve) => setImmediate(resolve));
    }
    async function request(sessionID: string) {
        const { agent, model } = sessions[sessionID];
        // A fresh reference per request, shared with its retry hook.
        const event = { sessionID, agent, model: { ...(model ?? agents.get(agent)!.model) } };
        await hooks["model.request"]({ ...event, kind: "primary" });
        return event;
    }
    async function failEvent(input: Request, decision?: Retry["decision"], error: Retry["error"] = { status: 429 }) {
        const event: Retry = { ...input, error, decision: decision ?? { retry: false } };
        await hooks.retry(event);
        return event;
    }
    async function fail(input: Request, decision?: Retry["decision"], error: Retry["error"] = { status: 429 }) {
        const initial = decision ?? { retry: false };
        const event: Retry = { ...input, error, decision: initial };
        await hooks.retry(event);
        // Without an explicit native policy, distinguish abstention from a veto.
        return !decision && event.decision === initial ? null : event.decision.retry;
    }
    return {
        sessions,
        rpc,
        reset,
        prompt,
        request,
        fail,
        failEvent,
        emit,
        messages,
        commands,
        close: dispose,
        before,
        pin,
    };
}
export type Server = Awaited<ReturnType<typeof openServer>>;
