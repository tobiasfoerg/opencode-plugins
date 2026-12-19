import { statusLines } from "./setup";
import type { BlockedNotice, Methods, Result, SwitchNotice } from "./types";

export const unavailable = "Could not reach Fallback. Check the plugin on the selected server and reload.";

export function connect(ctx: WindowContext, open: () => void) {
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Sessions = ctx.GetService("Sessions");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const System = ctx.GetService("System");
    const Notifications = ctx.GetService("Notifications");
    const current = () => Servers.Current() || "local";

    Server.OnEvent<SwitchNotice | BlockedNotice>("rpc.fallback.", { server: "*" }).Connect((event) => {
        const notice = event.data;
        if (!notice || (event.type !== "rpc.fallback.blocked" && event.type !== "rpc.fallback.switched")) return;
        const session = Sessions.Routed();
        if (
            !session ||
            session.id !== notice.sessionID ||
            session.serverId !== event.serverId ||
            session.serverId !== current()
        )
            return;
        if (event.type === "rpc.fallback.blocked") return Toast.Error(notice.reason);
        if (!("to" in notice)) return;
        const recovery = notice.reason === "Cooldown ended";
        Notifications.Notify({
            id: `fallback:${notice.sessionID}:${notice.to}`,
            title: recovery ? "Fallback recovered" : "Model fallback",
            body: `${notice.agent}: ${notice.from} → ${notice.to} · ${notice.reason}`,
            sessionId: notice.sessionID,
            server: session.serverId,
        });
    });

    async function rpc<K extends keyof Methods>(
        method: K,
        input: Methods[K]["input"],
        target: string,
        directory: string,
    ) {
        const options = directory ? { server: target, directory } : { server: target };
        const res = await Server.RpcAsync<{ output: Result<Methods[K]["output"]> }>("fallback", method, input, options);
        if (!res.ok || !res.json) throw new Error(unavailable);
        const data = res.json.output;
        if (!data) throw new Error(unavailable);
        if ("error" in data) throw new Error(data.error);
        return data;
    }

    async function show() {
        const session = Sessions.Routed();
        if (!session) return open();
        try {
            const result = await rpc("status", { sessionID: session.id }, session.serverId, session.directory);
            const lines = statusLines(result, System.Now());
            await Dialog.AlertAsync({ title: "Fallback", body: lines.join("\n") });
        } catch {
            Toast.Error(unavailable);
        }
    }

    async function reset() {
        const session = Sessions.Routed();
        if (!session) return Toast.Info("Open a session in Rune before resetting its model.");
        if (!Server.CanWrite()) return Toast.Info("This connection is read-only.");
        try {
            const result = await rpc("reset", { sessionID: session.id }, session.serverId, session.directory);
            Toast.Success(`Restored ${result.selected || "the preferred model"}`, session.serverId);
        } catch (e) {
            Toast.Error(e instanceof Error ? e.message : unavailable);
        }
    }
    return { Server, Sessions, current, rpc, show, reset };
}
