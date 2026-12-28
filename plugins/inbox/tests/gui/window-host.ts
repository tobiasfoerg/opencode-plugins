import assert from "node:assert/strict";
import type { Filter, Query } from "../../src/lib/types.ts";
import type { InboxRow, InboxView } from "../../src/lib/gui-rows.ts";

export type MockSignal<T extends unknown[] = []> = {
    Version(): number;
    Connect(listener: (...args: T) => void): { Disconnect(): void };
    Fire(...args: T): void;
};

export type MockEditor = {
    Text(): string;
    Changed: MockSignal;
    SetText(value: string): void;
};

export type MockSelectOption = {
    value: string;
    label?: string;
};

export type MockNode = {
    type?: string;
    key?: string;
    text?: string;
    label?: string;
    role?: string;
    children?: MockNode[];
    disabled?: boolean;
    value?: string;
    checked?: boolean;
    options?: MockSelectOption[];
    items?: Array<{ id?: string; label?: string; badge?: string; disabled?: boolean; value?: string }>;
    onPress?: () => unknown;
    onChange?: (event: { value?: unknown; checked?: boolean }) => unknown;
    onKey?: (event: { keyName?: string } & Record<string, unknown>) => unknown;
    onContextMenu?: (event: { x?: number; y?: number } & Record<string, unknown>) => unknown;
    [key: string]: unknown;
};

export type MockMenuEntry = {
    id?: string;
    kind?: string;
    title?: string;
    detail?: string;
    shortcut?: string;
    enabled?: boolean;
    checked?: boolean;
    [key: string]: unknown;
};

export type MockMenuOpenSpec = {
    anchorKey?: string;
    x?: number;
    y?: number;
    items: MockMenuEntry[];
    label?: string;
    side?: string;
    align?: string;
    [key: string]: unknown;
};

export type MockSettingsPage = {
    id: string;
    title: string;
    description?: string;
    icon?: string;
    entries?: unknown[];
    render: (v: unknown, props?: Record<string, unknown>) => MockNode;
    [key: string]: unknown;
};

export type MockMenuItem = {
    menu: string;
    id: string;
    title?: string;
    order?: number;
    icon?: string;
    when?: (sessionId: string) => unknown;
    enabled?: () => unknown;
    run: (sessionId?: string) => unknown;
    [key: string]: unknown;
};

export type MockDialog = {
    title: string;
    body?: string;
    confirmLabel?: string;
    destroy?: boolean;
    destructive?: boolean;
};

export type MockCommand = {
    id: string;
    title?: string;
    description?: string;
    keywords?: string;
    requiresSession?: boolean;
    run(input?: string): unknown;
};

export type MockPanelProps = {
    sessionId: string;
    directory: string;
    active: boolean;
    placement: "side" | "mobile";
    width: number;
    height: number;
    instance?: string;
    pane?: "side" | "split" | "bottom";
    compact?: boolean;
};

type MockPanel = {
    id: string;
    title: string;
    description?: string;
    icon?: string;
    order?: number;
    render(v: unknown, props: MockPanelProps): MockNode;
    onFocus?(props: MockPanelProps): void;
    onClose?(props: MockPanelProps): void;
};

type MockSlot = {
    id: string;
    at: string;
    order?: number;
    render(v: unknown, props: Record<string, unknown>): MockNode | null;
};

export type RpcCall = {
    method: string;
    input: unknown;
    options: { server: string; directory?: string };
};

export type MockReply = { output: unknown } | { error: Error } | { offline: true } | { promise: Promise<MockReply> };

export type MockSession = {
    id: string;
    serverId: string;
    directory: string;
    projectId?: string;
    agent?: string;
};

export type ScrollCall = {
    sessionId: string;
    messageId: string;
    options?: { highlight?: boolean };
};

export type TabCall = {
    server?: string;
    sessionId?: string;
    directory?: string;
    focus?: boolean;
};

export type MockViewEntry = {
    messageId: string;
};

export type MockState = {
    server: string;
    screen?: { kind: string; sessionId?: string; server?: string; directory?: string };
    routed?: MockSession;
    routerError?: Error;
    anchor: string | null;
    turns: Record<string, MockViewEntry[]>;
    scrollResult?: boolean | ((sessionId: string, messageId: string, options?: { highlight?: boolean }) => boolean);
    pendingScroll?: boolean;
    scrollCalls: ScrollCall[];
    tabResult?: string | null;
    tabError?: Error;
    tabCalls: TabCall[];
    panelOpened?: string;
    opener?: unknown;
    panel?: MockPanel;
    commands: Record<string, MockCommand>;
    menuItems: MockMenuItem[];
    confirm: boolean | Promise<boolean>;
    dialogs: MockDialog[];
    replies: MockReply[];
    defaultView: (query: Query) => InboxView;
    infos: string[];
    errors: string[];
    info?: string;
    error?: string;
    alerts: string[];
    editorInitial: string;
    signals: MockSignal[];
    memoVersions: string[];
    panelProps: MockPanelProps;
    subscription?: { type: string; options: { server: string } };
    connected?: boolean;
    menuOpens: MockMenuOpenSpec[];
    menuResult?: string | null | ((spec: MockMenuOpenSpec) => string | null | undefined | Promise<string>);
    menuError?: Error;
    autoCounts?: boolean;
    settingsPages: Record<string, MockSettingsPage>;
    settingsOpened?: string;
    panelState: "closed" | "listed" | "selected" | "visible";
    focusedKey?: string;
    focusCalls: string[];
    toasts: Array<{
        title: string;
        description?: string;
        variant?: string;
        actions?: Array<{ label: string; run?: () => unknown }>;
        [key: string]: unknown;
    }>;
};

export type MockWindowHost = {
    state: MockState;
    calls: RpcCall[];
    commands: Record<string, MockCommand>;
    signals: MockSignal[];
    panel: () => MockPanel;
    slot: (id?: string) => MockSlot;
    renderSlot: (id?: string) => MockNode | null;
    render: (props?: Partial<MockPanelProps>) => MockNode;
    closePanel: (props?: Partial<MockPanelProps>) => void;
    find: (key: string) => MockNode | undefined;
    get: (key: string) => MockNode;
    text: () => string;
    press: (key: string) => Promise<void>;
    change: (key: string, value: string) => Promise<void>;
    toggle: (key: string, checked?: boolean) => Promise<void>;
    flush: () => Promise<void>;
    emitChanged: (options?: { server?: string; type?: string; data?: unknown }) => void;
    emitConnected: (up: boolean) => void;
    emitRouted: (session?: MockSession) => void;
    emitScreen: (screen: MockState["screen"]) => void;
    emitServersChanged: () => void;
    emitTimelineAnchor: (messageId?: string | null) => void;
    emitTimelineChanged: () => void;
    settings: (id?: string) => MockSettingsPage;
    renderSettings: (props?: Record<string, unknown>) => MockNode;
    key: (key: string, keyName: string) => Promise<void>;
    contextMenu: (key: string, x?: number, y?: number) => Promise<void>;
};

function signal<T extends unknown[] = []>(): MockSignal<T> {
    let version = 0;
    const listeners: ((...args: T) => void)[] = [];
    return {
        Version: () => version,
        Connect(listener) {
            listeners.push(listener);
            return {
                Disconnect() {
                    const index = listeners.indexOf(listener);
                    if (index >= 0) listeners.splice(index, 1);
                },
            };
        },
        Fire(...args) {
            version++;
            for (const listener of listeners.slice()) listener(...args);
        },
    };
}

export function emptyView(rows: InboxRow[] = []): InboxView {
    return { enabled: true, gap: false, rows };
}

export function disclosureStore() {
    const Changed = signal<[boolean]>();
    let saved = true;
    const writes: boolean[] = [];
    return {
        writes,
        Value(name: string, initial: boolean) {
            assert.equal(name, "sidebarAttentionExpanded");
            assert.equal(initial, true);
            return {
                Get: () => saved,
                Changed,
                Version: () => Changed.Version(),
                Set(value: boolean) {
                    assert.equal(typeof value, "boolean");
                    writes.push(value);
                    saved = value;
                    Changed.Fire(value);
                },
            };
        },
    };
}

export function createWindowHost(
    setup: (ctx: unknown) => void,
    store?: ReturnType<typeof disclosureStore>,
): MockWindowHost {
    const calls: RpcCall[] = [];
    const commands: Record<string, MockCommand> = {};
    const signals: MockSignal[] = [];
    const routedChanged = signal<[MockSession | undefined]>();
    const routeChanged = signal<[NonNullable<MockState["screen"]>]>();
    const serversChanged = signal();
    const serverConnected = signal<[boolean]>();
    const timelineChanged = signal();
    const timelineAnchorChanged = signal<[string | undefined]>();
    const panels = new Map<string, MockPanel>();
    const slots = new Map<string, MockSlot>();
    const serverEventListeners: ((event: {
        type: string;
        data: unknown;
        serverId: string;
        server?: string;
    }) => void)[] = [];

    const state: MockState = {
        server: "remote",
        routed: { id: "one", serverId: "remote", directory: "/repo", projectId: "project-one", agent: "helper" },
        anchor: null,
        turns: {},
        scrollResult: true,
        scrollCalls: [],
        tabCalls: [],
        commands,
        menuItems: [],
        confirm: false,
        dialogs: [],
        replies: [],
        defaultView: () => emptyView(),
        infos: [],
        errors: [],
        alerts: [],
        editorInitial: "",
        signals,
        memoVersions: [],
        menuOpens: [],
        settingsPages: {},
        panelState: "closed",
        focusCalls: [],
        toasts: [],
        panelProps: {
            sessionId: "one",
            directory: "/repo",
            active: true,
            placement: "side",
            width: 390,
            height: 640,
        },
    };

    const route = () =>
        state.screen ?? {
            kind: state.routed ? "session" : "home",
            sessionId: state.routed?.id,
            directory: state.routed?.directory,
            server: state.routed?.serverId === "local" ? "sidecar" : (state.routed?.serverId ?? state.server),
        };
    const services = {
        App: { Route: route, RouteChanged: routeChanged },
        Store: store,
        Servers: {
            Current: () => state.server,
            Changed: serversChanged,
        },
        Sessions: {
            Routed: () => state.routed ?? null,
            List: () => (state.routed ? [state.routed] : []),
            RoutedChanged: routedChanged,
        },
        Server: {
            CanWrite: () => false,
            async RpcAsync(
                rpcId: string,
                method: string,
                input: unknown,
                options: { server: string; directory?: string },
            ) {
                assert.equal(rpcId, "inbox");
                calls.push(structuredClone({ method, input, options }));
                const query = input as Query;
                // Background count queries reuse the deterministic view unless a test opts in to queueing them.
                const autoCount = state.autoCounts !== false && method === "list" && query.filter === "all";
                let reply: MockReply =
                    (autoCount ? undefined : state.replies.shift()) ??
                    (method === "list" ? { output: state.defaultView(query) } : { output: { applied: true } });
                while ("promise" in reply) reply = await reply.promise;
                if ("error" in reply) throw reply.error;
                if ("offline" in reply) return { ok: false, status: 0, text: "" };
                return {
                    ok: true,
                    status: 200,
                    json: { output: structuredClone(reply.output) },
                    text: "",
                };
            },
            OnEvent(type: string, options: { server: string }) {
                state.subscription = { type, options };
                return {
                    Connect(
                        listener: (event: { type: string; data: unknown; serverId: string; server?: string }) => void,
                    ) {
                        serverEventListeners.push(listener);
                        return { Disconnect() {} };
                    },
                };
            },
            Connected: serverConnected,
        },
        Layout: {
            OpenPanel(id: string) {
                state.panelOpened = id;
                if (id === "inbox") state.panelState = "selected";
                state.panel?.onFocus?.(props());
            },
            OpenSettings(pageId?: string) {
                state.settingsOpened = pageId ?? "";
            },
            PanelState(id: string, sessionId?: string) {
                if (id !== "inbox") return "closed";
                if (sessionId && state.routed && sessionId !== state.routed.id) return "closed";
                return state.panelState;
            },
            Focus(key: string) {
                state.focusedKey = key;
                state.focusCalls.push(key);
            },
        },
        Menu: {
            async OpenAsync(spec: MockMenuOpenSpec) {
                state.menuOpens.push(structuredClone(spec));
                if (state.menuError) throw state.menuError;
                if (typeof state.menuResult === "function") return state.menuResult(spec);
                return state.menuResult ?? null;
            },
        },
        Tabs: {
            Open(spec: TabCall = {}) {
                state.tabCalls.push(structuredClone(spec));
                if (state.tabError) throw state.tabError;
                if (state.tabResult !== undefined) return state.tabResult;
                return `tab:${spec.sessionId ?? "draft"}`;
            },
        },
        Timeline: {
            Turns(sessionId?: string) {
                return state.turns[sessionId ?? state.routed?.id ?? ""] ?? [];
            },
            ActiveMessage: () => state.anchor,
            ScrollToMessage(sessionId: string, messageId: string, options?: { highlight?: boolean }) {
                state.scrollCalls.push(structuredClone({ sessionId, messageId, options }));
                const result =
                    typeof state.scrollResult === "function"
                        ? state.scrollResult(sessionId, messageId, options)
                        : (state.scrollResult ?? true);
                if (result && !state.pendingScroll) {
                    state.anchor = messageId;
                    timelineAnchorChanged.Fire(messageId);
                }
                return result;
            },
            Changed: timelineChanged,
            ActiveMessageChanged: timelineAnchorChanged,
        },
        Dialog: {
            async ConfirmAsync(spec: MockDialog) {
                state.dialogs.push(structuredClone(spec));
                return state.confirm;
            },
        },
        Toast: {
            Info(text: string) {
                state.info = text;
                state.infos.push(text);
            },
            Error(text: string) {
                state.error = text;
                state.errors.push(text);
            },
            Success() {},
            Show(spec: {
                title: string;
                description?: string;
                variant?: string;
                actions?: Array<{ label: string; run?: () => unknown }>;
                [key: string]: unknown;
            }) {
                state.toasts.push({ ...spec, actions: spec.actions?.map((action) => ({ ...action })) });
                return {
                    Dismiss() {},
                    Update() {},
                };
            },
        },
        I18n: {
            Date(ms: number, style: string) {
                return `CLIENT_TIME(${ms},${style})`;
            },
            RelativeTime(value: number, unit: string) {
                if (value === 0) return "REL_NOW";
                return `REL(${value},${unit})`;
            },
            RelativeDay(days: number) {
                if (days === -1) return "REL_YESTERDAY";
                if (days === 0) return "REL_TODAY";
                if (days === 1) return "REL_TOMORROW";
                return null;
            },
            Locale() {
                return { tag: "en-US" };
            },
        },
    };

    const host = {
        GetService(name: keyof typeof services) {
            return services[name];
        },
        CreateSignal() {
            const created = signal();
            signals.push(created);
            return created;
        },
        CreateEditor(text: string) {
            let value = text;
            const editorChanged = signal();
            return {
                Text: () => value,
                Changed: editorChanged,
                SetText(next: string) {
                    value = next;
                    editorChanged.Fire();
                },
            };
        },
        AddPanel(spec: MockPanel) {
            panels.set(spec.id, spec);
            state.panel = spec;
        },
        AddSettingsPage(spec: MockSettingsPage) {
            state.settingsPages[spec.id] = spec;
        },
        AddSlot(spec: MockSlot) {
            assert.equal(spec.at, "sidebar.section");
            assert.equal(spec.id, "sidebar");
            assert.equal(slots.size, 0);
            slots.set(`${spec.at}:${spec.id}`, spec);
        },
        AddCommand(spec: MockCommand) {
            commands[spec.id] = spec;
        },
        AddMenuItem(spec: MockMenuItem) {
            state.menuItems.push(spec);
        },
    };
    const task = {
        spawn(callback: () => unknown) {
            callback();
            return 0;
        },
    };
    (globalThis as typeof globalThis & { task?: typeof task }).task = task;
    setup(host);

    const mockView = {
        dark: false,
        reducedMotion: false,
        Memo(_key: string, version: string, build: () => MockNode) {
            state.memoVersions.push(version);
            return build();
        },
        Handler(callback: (event: unknown) => unknown) {
            return callback;
        },
    };

    function panel(): MockPanel {
        if (!state.panel) throw new Error("Panel was not registered");
        return state.panel;
    }

    function slot(id = "sidebar"): MockSlot {
        const found = slots.get(`sidebar.section:${id}`);
        if (!found) throw new Error("Sidebar slot was not registered");
        return found;
    }

    function renderSlot(id = "sidebar"): MockNode | null {
        return slot(id).render(mockView, { server: route().server, directory: route().directory });
    }

    function props(overrides: Partial<MockPanelProps> = {}): MockPanelProps {
        return {
            ...state.panelProps,
            sessionId: state.routed?.id ?? "one",
            directory: state.routed?.directory ?? "/repo",
            ...overrides,
        };
    }

    function render(overrides: Partial<MockPanelProps> = {}): MockNode {
        return panel().render(mockView, props(overrides));
    }

    function visit(node: MockNode, result: MockNode[]) {
        result.push(node);
        node.children?.forEach((child) => visit(child, result));
    }

    function nodes(): MockNode[] {
        const result: MockNode[] = [];
        visit(render(), result);
        return result;
    }

    function find(key: string): MockNode | undefined {
        return nodes().find((node) => node.key === key);
    }

    function get(key: string): MockNode {
        const node = find(key);
        if (!node) throw new Error(`Missing node: ${key}`);
        return node;
    }

    function text(): string {
        return nodes()
            .map((node) => (typeof node.text === "string" ? node.text : ""))
            .filter(Boolean)
            .join(" ");
    }

    async function flush(): Promise<void> {
        for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    async function press(key: string): Promise<void> {
        const node = get(key);
        if (!node.onPress) throw new Error(`Node is not pressable: ${key}`);
        await node.onPress();
        await flush();
    }

    async function change(key: string, value: string): Promise<void> {
        const node = get(key);
        if (!node.onChange) throw new Error(`Node is not changeable: ${key}`);
        await node.onChange({ value });
        await flush();
    }

    async function toggle(key: string, checked?: boolean): Promise<void> {
        const node = get(key);
        if (!node.onChange) throw new Error(`Node is not toggleable: ${key}`);
        await node.onChange({ checked: checked ?? !node.checked });
        await flush();
    }

    function emitChanged(options: { server?: string; type?: string; data?: unknown } = {}): void {
        const event = {
            type: options.type ?? "rpc.inbox.changed",
            data: options.data ?? {},
            serverId: options.server ?? state.server,
            server: options.server ?? state.server,
        };
        for (const listener of serverEventListeners.slice()) listener(event);
    }

    function emitConnected(up: boolean): void {
        state.connected = up;
        serverConnected.Fire(up);
    }

    function emitRouted(session?: MockSession): void {
        state.screen = undefined;
        state.routed = session;
        routedChanged.Fire(session);
        routeChanged.Fire(route());
    }

    function emitScreen(screen: MockState["screen"]) {
        state.screen = screen;
        routeChanged.Fire(route());
    }

    function emitServersChanged(): void {
        serversChanged.Fire();
    }

    function emitTimelineAnchor(messageId?: string | null): void {
        state.anchor = messageId ?? null;
        timelineAnchorChanged.Fire(messageId ?? undefined);
    }

    function emitTimelineChanged(): void {
        timelineChanged.Fire();
    }

    function closePanel(overrides: Partial<MockPanelProps> = {}): void {
        panel().onClose?.(props(overrides));
        state.panelState = "closed";
    }

    function settings(id = "inbox"): MockSettingsPage {
        const found = state.settingsPages[id];
        if (!found) throw new Error(`Settings page was not registered: ${id}`);
        return found;
    }

    function renderSettings(overrides: Record<string, unknown> = {}): MockNode {
        return settings().render(mockView, overrides);
    }

    async function key(key: string, keyName: string): Promise<void> {
        const node = get(key);
        if (!node.onKey) throw new Error(`Node is not key-handled: ${key}`);
        await node.onKey({ keyName });
        await flush();
    }

    async function contextMenu(key: string, x?: number, y?: number): Promise<void> {
        const node = get(key);
        if (!node.onContextMenu) throw new Error(`Node is not context-clickable: ${key}`);
        await node.onContextMenu({ x, y });
        await flush();
    }

    return {
        state,
        calls,
        commands,
        signals,
        panel,
        slot,
        renderSlot,
        render,
        closePanel,
        find,
        get,
        text,
        press,
        change,
        toggle,
        flush,
        emitChanged,
        emitConnected,
        emitRouted,
        emitScreen,
        emitServersChanged,
        emitTimelineAnchor,
        emitTimelineChanged,
        settings,
        renderSettings,
        key,
        contextMenu,
    };
}

export function row(overrides: Partial<InboxRow> & Pick<InboxRow, "id">): InboxRow {
    return {
        revision: 1,
        source: "one",
        at: 1000,
        kind: "reply",
        unread: true,
        saved: false,
        archived: false,
        snooze: 0,
        ...overrides,
    };
}

export function filterRows(rows: InboxRow[], filter: Filter): InboxRow[] {
    const now = 5000;
    return rows.filter((item) => {
        const snoozed = item.snooze > now;
        switch (filter) {
            case "all":
                return true;
            case "review":
                return (
                    !item.archived &&
                    !snoozed &&
                    !(item.resolved === true && !item.action) &&
                    (item.unread || item.action !== undefined)
                );
            case "unread":
                return !item.archived && !snoozed && item.unread;
            case "actions":
                return !item.archived && !snoozed && item.action !== undefined;
            case "saved":
                return item.saved;
            case "archived":
                return item.archived;
            case "snoozed":
                return !item.archived && snoozed;
        }
    });
}
