import type { BulkInput, Query } from "./types.ts";
import { extractPreview } from "./preview.ts";
import {
    sanitizeView,
    type ChangeInput,
    type InboxRow,
    type InboxView,
    type PreferencesInput,
    type SubscriptionInput,
} from "./gui-rows.ts";

export const unavailable = "Could not reach Inbox. Check the plugin on the selected server and reload.";
export const unexpected = "Inbox returned an unexpected response. Reload or check the plugin on the selected server.";

export type ClientI18n = {
    Date?: (
        ms: number,
        style: "time" | "monthDay" | "monthDayYear" | "dateTime" | "monthDayTime" | "monthDayYearTime",
    ) => string;
    RelativeTime?: (value: number, unit: "second" | "minute" | "hour" | "day" | "week" | "month" | "year") => string;
    RelativeDay?: (days: number) => string | null;
    Locale?: () => { tag?: string };
};

export const PREVIEW_MAX_LENGTH = 90;

/** Normalize a server-supplied preview; drop credentials and unsupported fields. */
export function safePreview(value: unknown): string | undefined {
    return typeof value === "string" ? extractPreview(value) : undefined;
}

/**
 * Preserve only the bounded display preview on sanitized rows. The shared
 * sanitizer rejects unknown fields, so read the exact `preview` property from
 * the raw output for rows the sanitizer already accepted.
 */
export function attachPreviews(view: InboxView, raw: unknown): InboxView {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return view;
    const rows = (raw as Record<string, unknown>).rows;
    if (!Array.isArray(rows)) return view;
    const previews = new Map<string, string>();
    for (const entry of rows) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const value = entry as Record<string, unknown>;
        if (typeof value.id !== "string" || !value.id) continue;
        const preview = safePreview(value.preview);
        if (preview) previews.set(value.id, preview);
    }
    for (const row of view.rows) {
        if (typeof (row as InboxRow & { preview?: unknown }).preview === "string") continue;
        const preview = previews.get(row.id);
        if (preview) (row as InboxRow & { preview?: string }).preview = preview;
    }
    return view;
}

function optionalService<T>(ctx: WindowContext, name: string): T | undefined {
    try {
        return (ctx as unknown as { GetService(name: string): T | undefined }).GetService(name);
    } catch {
        return undefined;
    }
}

export function connect(ctx: WindowContext) {
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Sessions = ctx.GetService("Sessions");
    const Layout = ctx.GetService("Layout");
    const Toast = ctx.GetService("Toast");
    const Timeline = optionalService<TimelineService>(ctx, "Timeline");
    const Tabs = optionalService<TabsService>(ctx, "Tabs");
    const Dialog = optionalService<DialogService>(ctx, "Dialog");
    const Menu = optionalService<MenuService>(ctx, "Menu");
    const I18n = optionalService<ClientI18n>(ctx, "I18n");
    const App = optionalService<AppService>(ctx, "App");
    const Store = optionalService<StoreService>(ctx, "Store");
    const current = () => Servers.Current() ?? "";

    async function list(query: Query, target: string, directory: string): Promise<InboxView> {
        const options = directory ? { server: target, directory } : { server: target };
        let res: ServerResponse<{ output?: unknown }>;
        try {
            res = await Server.RpcAsync<{ output?: unknown }>("inbox", "list", query, options);
        } catch {
            throw new Error(unavailable);
        }
        if (!res || !res.ok || !res.json || typeof res.json !== "object") throw new Error(unavailable);
        const output = (res.json as { output?: unknown }).output;
        const view = sanitizeView(output);
        if (!view) throw new Error(unexpected);
        return attachPreviews(view, output);
    }

    async function appliedReply(
        method: "change" | "bulk" | "undoBulk" | "preferences" | "subscription",
        input: ChangeInput | BulkInput | PreferencesInput | SubscriptionInput,
        target: string,
        directory: string,
    ): Promise<boolean> {
        const options = directory ? { server: target, directory } : { server: target };
        let res: ServerResponse<{ output?: unknown }>;
        try {
            res = await Server.RpcAsync<{ output?: unknown }>("inbox", method, input, options);
        } catch {
            throw new Error(unavailable);
        }
        if (!res || !res.ok || !res.json || typeof res.json !== "object") throw new Error(unavailable);
        const output = (res.json as { output?: unknown }).output;
        if (!output || typeof output !== "object" || Array.isArray(output)) throw new Error(unexpected);
        const applied = (output as Record<string, unknown>).applied;
        if (typeof applied !== "boolean") throw new Error(unexpected);
        return applied;
    }

    const change = (input: ChangeInput, target: string, directory: string) =>
        appliedReply("change", input, target, directory);
    const bulk = (input: BulkInput, target: string, directory: string) =>
        appliedReply("bulk", input, target, directory);
    const undoBulk = (input: BulkInput, target: string, directory: string) =>
        appliedReply("undoBulk", input, target, directory);
    const preferences = (input: PreferencesInput, target: string, directory: string) =>
        appliedReply("preferences", input, target, directory);
    const subscription = (input: SubscriptionInput, target: string, directory: string) =>
        appliedReply("subscription", input, target, directory);

    return {
        App,
        Store,
        Server,
        Servers,
        Sessions,
        Layout,
        Toast,
        Dialog,
        Timeline,
        Tabs,
        Menu,
        I18n,
        current,
        list,
        change,
        bulk,
        undoBulk,
        preferences,
        subscription,
    };
}
