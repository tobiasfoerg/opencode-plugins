import assert from "node:assert/strict";
import type { Report, ReportChange, ReportQuery } from "../../src/lib/report-types.ts";
import type { BlockedNotice, Result, Save, Settings, Status, SwitchNotice } from "../../src/lib/types.ts";

export type MockSignal = {
    Version(): number;
    Connect(listener: () => void): void;
    Fire(): void;
};

type MockTask = {
    spawn(callback: () => unknown): number;
};

export type MockEditor = {
    Text(): string;
    Changed: MockSignal;
    SetText(value: string): void;
};

export type MockSelectOption = {
    value: string;
    label?: string;
    description?: string;
};

export type MockNode = {
    type?: string;
    key?: string;
    text?: string;
    children?: MockNode[];
    disabled?: boolean;
    value?: string;
    options?: MockSelectOption[];
    checked?: boolean;
    items?: { id: string; label?: string; disabled?: boolean }[];
    onPress?: () => unknown;
    onChange?: (event: { value?: unknown; checked?: boolean }) => unknown;
    editor?: MockEditor;
};

export type MockCommand = {
    id?: string;
    title?: string;
    slash?: unknown;
    run(input?: string): unknown;
};

export type MockDialog = {
    title?: string;
    body?: string;
    options?: MockSelectOption[];
    placeholder?: string;
    initial?: string;
    confirmLabel?: string;
    cancelLabel?: string;
    destructive?: boolean;
};

export type MockNotification = {
    id?: string;
    title: string;
    body: string;
    sessionId?: string;
    server?: string;
};

export type RpcCall = {
    method: string;
    input: unknown;
    options: { server: string; directory?: string };
};

type MockView = {
    Handler(fn: () => unknown): () => unknown;
    Memo<T>(key: string, version: string, fn: () => T): T;
};

export type MockSettingsPage = {
    id: string;
    title: string;
    icon: string;
    description: string;
    entries: readonly unknown[];
    render(v: MockView): MockNode;
};

export type MockReportSession = {
    id: string;
    serverId: string;
    directory?: string;
    projectId?: string;
};

export type MockState = {
    server: string;
    writable: boolean;
    confirm: boolean;
    answers: unknown[];
    dialogs: MockDialog[];
    settings: Settings;
    report: Report;
    sessions?: MockReportSession[];
    offline?: boolean;
    stale?: boolean;
    reportError?: string;
    exportSupported?: boolean;
    exportResult?: boolean;
    exportError?: string;
    exports?: { name: string; content: string }[];
    onConfirm?: () => void;
    subscription?: { type: string; options: { server: string } };
    open?: string;
    info?: string;
    error?: string;
    notifications?: MockNotification[];
    alert?: string;
    page: MockSettingsPage;
};

type MockServerEvent = {
    data: SwitchNotice | BlockedNotice;
    serverId: string;
    type: string;
};

export type MockWindowHost = {
    state: MockState;
    calls: RpcCall[];
    commands: Record<string, MockCommand>;
    signals: MockSignal[];
    find: (key: string) => MockNode | undefined;
    get: (key: string) => MockNode;
    change: (key: string, value: string) => void;
    toggle: (key: string, checked?: boolean) => Promise<void>;
    text: () => string;
    press: (key: string) => Promise<void>;
    flush: () => Promise<unknown[]>;
    emit: (data: SwitchNotice | BlockedNotice, serverId?: string, type?: string) => void;
};

function signal(): MockSignal {
    let version = 0;
    const listeners: (() => void)[] = [];
    return {
        Version: () => version,
        Connect(listener) {
            listeners.push(listener);
        },
        Fire() {
            version++;
            for (const listener of listeners) listener();
        },
    };
}

export function createWindowHost(setup: (ctx: unknown) => void): MockWindowHost {
    const calls: RpcCall[] = [];
    const tasks: unknown[] = [];
    const signals: MockSignal[] = [];
    const serverEvents: Record<string, (event: MockServerEvent) => void> = {};
    const commands: Record<string, MockCommand> = {};
    const pages = new Map<string, MockSettingsPage>();
    let firstPage: MockSettingsPage | undefined;
    const session: MockReportSession & { agent: string } = {
        id: "one",
        agent: "helper",
        serverId: "remote",
        directory: "/repo",
        projectId: "project-one",
    };
    const state: MockState = {
        server: "remote",
        writable: true,
        confirm: false,
        answers: [],
        dialogs: [],
        settings: {
            revision: "r1",
            config: { agents: { build: ["a/one", "missing/x"] }, providers: {}, cooldownSeconds: 600 },
            agents: ["build", "helper"],
            models: [
                { providerID: "a", id: "one", variants: ["fast"] },
                { providerID: "b", id: "two", variants: [] },
            ],
        },
        report: {
            steps: 12,
            tokens: 4200,
            cost: 0.1234,
            tokenSamples: 12,
            costSamples: 10,
            scope: "session",
            from: 1000,
            to: 5000,
            enabled: true,
            days: 30,
            since: 1000,
            gaps: 1,
            executions: 4,
            affected: 3,
            hops: 3,
            recovered: 2,
            failed: 1,
            interrupted: 0,
            unknown: 0,
            blocked: 1,
            recoveryMs: 1500,
            nativeRetries: 2,
            manual: 1,
            cooldown: 0,
            exhausted: 0,
            models: [
                {
                    model: "a/one",
                    selected: "a/one",
                    steps: 8,
                    tokens: 3000,
                    cost: 0.1,
                    tokenSamples: 8,
                    costSamples: 7,
                },
                {
                    model: "b/two",
                    selected: "a/one",
                    steps: 4,
                    tokens: 1200,
                    cost: 0.0234,
                    tokenSamples: 4,
                    costSamples: 3,
                },
            ],
            agents: [
                {
                    agent: "build",
                    child: false,
                    steps: 9,
                    tokens: 3200,
                    cost: 0.11,
                    tokenSamples: 9,
                    costSamples: 8,
                },
                {
                    agent: "helper",
                    child: true,
                    steps: 3,
                    tokens: 1000,
                    cost: 0.0134,
                    tokenSamples: 3,
                    costSamples: 2,
                },
            ],
            fallbacks: [{ agent: "build", from: "a/one", to: "b/two", reason: "HTTP 503", count: 2 }],
        },
        exportSupported: true,
        page: null as unknown as MockSettingsPage,
    };
    const workspace = {
        get SaveFileAsAsync() {
            if (!state.exportSupported) return undefined;
            return async (name: string, content: string) => {
                if (state.exportError) throw new Error(state.exportError);
                (state.exports ||= []).push({ name, content });
                return state.exportResult ?? true;
            };
        },
    };
    function emptyReport(report: Report) {
        report.steps = 0;
        report.tokens = null;
        report.cost = null;
        report.tokenSamples = 0;
        report.costSamples = 0;
        report.gaps = 0;
        report.executions = 0;
        report.affected = 0;
        report.hops = 0;
        report.recovered = 0;
        report.failed = 0;
        report.interrupted = 0;
        report.unknown = 0;
        report.blocked = 0;
        report.recoveryMs = null;
        report.nativeRetries = 0;
        report.manual = 0;
        report.cooldown = 0;
        report.exhausted = 0;
        report.models = [];
        report.agents = [];
        report.fallbacks = [];
    }
    const services = {
        Servers: { Current: () => state.server },
        Sessions: {
            Routed: () => session,
            List: (options?: { server?: string }) => {
                const list = state.sessions ?? [session];
                return list.filter((item) => !options?.server || item.serverId === options.server);
            },
        },
        Server: {
            CanWrite: () => state.writable,
            async RpcAsync(id: string, method: string, input: unknown, options: RpcCall["options"]) {
                assert.equal(id, "fallback");
                calls.push(structuredClone({ method, input, options }));
                if (state.offline) return { ok: false };
                let output: Result<Settings | Status | Report> = state.settings;
                if (method === "save") {
                    const save = input as Save;
                    if (state.stale) output = { error: "Settings changed on the server. Reload before saving." };
                    else state.settings.config = save.config;
                }
                if (method === "status") {
                    output = {
                        agent: "helper",
                        selected: "b/two",
                        preferred: "a/one",
                        chain: ["a/one", "b/two"],
                        cooldowns: { "a/one": 5500 },
                        rule: "agent:helper",
                        lastFailure: { model: "a/one", reason: "HTTP 503", at: 400 },
                        disabled: false,
                        diagnostics: ["Provider unavailable"],
                    };
                }
                if (method === "reset") {
                    output = {
                        agent: "helper",
                        selected: "a/one",
                        preferred: "a/one",
                        chain: ["a/one", "b/two"],
                        cooldowns: {},
                        rule: "agent:helper",
                    };
                }
                if (method === "report") {
                    if (state.reportError) output = { error: state.reportError };
                    else {
                        const query = input as ReportQuery;
                        const next = structuredClone(state.report);
                        next.scope = query.scope === "project" ? "project" : "session";
                        if (query.range === "custom" && query.from !== undefined && query.to !== undefined) {
                            next.from = query.from;
                            next.to = query.to;
                        }
                        output = next;
                    }
                }
                if (method === "reportChange") {
                    const change = input as ReportChange;
                    if (change.enabled !== undefined) state.report.enabled = change.enabled;
                    if (change.days !== undefined) state.report.days = change.days;
                    if (change.clear) {
                        emptyReport(state.report);
                        state.report.since = null;
                    }
                    if (state.report.enabled && state.report.since === null) state.report.since = 500;
                    output = structuredClone(state.report);
                }
                return { ok: true, json: { output: structuredClone(output) } };
            },
            OnEvent(type: string, options: { server: string }) {
                state.subscription = { type, options };
                return {
                    Connect(listener: (event: MockServerEvent) => void) {
                        serverEvents[type] = listener;
                    },
                };
            },
        },
        Layout: {
            OpenSettings(id: string) {
                state.open = id;
                const page = pages.get(id);
                if (page) state.page = page;
            },
        },
        Workspace: workspace,
        Toast: {
            Success() {},
            Info(text: string) {
                state.info = text;
            },
            Error(text: string) {
                state.error = text;
            },
        },
        Notifications: {
            Notify(spec: MockNotification) {
                (state.notifications ||= []).push(spec);
            },
        },
        System: { Now: () => 500 },
        Dialog: {
            SelectAsync(spec: MockDialog) {
                state.dialogs.push(spec);
                return state.answers.shift();
            },
            PromptAsync(spec: MockDialog) {
                state.dialogs.push(spec);
                return state.answers.shift();
            },
            async ConfirmAsync(spec: MockDialog) {
                state.dialogs.push(spec);
                state.onConfirm?.();
                return state.confirm;
            },
            AlertAsync({ body }: { body: string }) {
                state.alert = body;
            },
        },
    };
    const host = {
        GetService: (name: keyof typeof services) => services[name],
        CreateSignal() {
            const created = signal();
            signals.push(created);
            return created;
        },
        CreateEditor(text: string) {
            const changed = signal();
            return {
                Text: () => text,
                Changed: changed,
                SetText(value: string) {
                    text = value;
                    changed.Fire();
                },
            };
        },
        AddSettingsPage(spec: MockSettingsPage) {
            pages.set(spec.id, spec);
            if (!firstPage) {
                firstPage = spec;
                state.page = spec;
            }
        },
        AddCommand(spec: MockCommand & { id: string }) {
            commands[spec.id] = spec;
        },
    };
    const task: MockTask = {
        spawn(callback) {
            tasks.push(callback());
            return tasks.length;
        },
    };
    (globalThis as typeof globalThis & { task?: MockTask }).task = task;
    setup(host);

    function render(): MockNode[] {
        const root = state.page.render({
            Handler: (fn) => fn,
            Memo: (_, __, fn) => fn(),
        });
        const nodes: MockNode[] = [];
        function visit(node: MockNode) {
            nodes.push(node);
            node.children?.forEach(visit);
        }
        visit(root);
        return nodes;
    }
    const find = (key: string) => render().find((node) => node.key === key);
    function get(key: string): MockNode {
        const node = find(key);
        if (!node) throw new Error(`Missing node: ${key}`);
        return node;
    }
    function change(key: string, value: string) {
        const node = get(key);
        if (!node.onChange) throw new Error(`Node is not changeable: ${key}`);
        node.onChange({ value });
    }
    async function toggle(key: string, checked?: boolean) {
        const node = get(key);
        if (!node.onChange) throw new Error(`Node is not toggleable: ${key}`);
        await node.onChange({ checked: checked ?? !node.checked });
        await flush();
    }
    const text = () =>
        render()
            .map((node) => node.text ?? "")
            .join(" ");
    async function flush() {
        let settled: unknown[] = [];
        while (tasks.length) {
            const batch = tasks.splice(0);
            settled = settled.concat(await Promise.all(batch));
        }
        return settled;
    }
    async function press(key: string) {
        const node = get(key);
        if (!node.onPress) throw new Error(`Node is not pressable: ${key}`);
        await node.onPress();
        await flush();
    }
    function emit(data: SwitchNotice | BlockedNotice, serverId = "remote", type = "rpc.fallback.switched") {
        const listener = serverEvents["rpc.fallback."];
        if (!listener) throw new Error("Missing RPC event subscription");
        listener({ data, serverId, type });
    }
    return { state, calls, commands, signals, find, get, change, toggle, text, press, flush, emit };
}
