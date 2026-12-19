import assert from "node:assert/strict";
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
    onPress?: () => unknown;
    onChange?: (event: { value: unknown }) => void;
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

export type MockState = {
    server: string;
    writable: boolean;
    confirm: boolean;
    answers: unknown[];
    dialogs: MockDialog[];
    settings: Settings;
    offline?: boolean;
    stale?: boolean;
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
    const session = { id: "one", agent: "helper", serverId: "remote", directory: "/repo" };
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
        page: null as unknown as MockSettingsPage,
    };
    const services = {
        Servers: { Current: () => state.server },
        Sessions: { Routed: () => session },
        Server: {
            CanWrite: () => state.writable,
            async RpcAsync(id: string, method: string, input: unknown, options: RpcCall["options"]) {
                assert.equal(id, "fallback");
                calls.push(structuredClone({ method, input, options }));
                if (state.offline) return { ok: false };
                let output: Result<Settings | Status> = state.settings;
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
            },
        },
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
            ConfirmAsync(spec: MockDialog) {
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
            state.page = spec;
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
    const text = () =>
        render()
            .map((node) => node.text ?? "")
            .join(" ");
    const flush = () => Promise.all(tasks.splice(0));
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
    return { state, calls, commands, signals, find, get, change, text, press, flush, emit };
}
