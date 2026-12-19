import { Plugin } from "@opencode/plugin/tui";
import rpc from "./rpc.ts";
import { configure } from "./editor.ts";
import { statusLines } from "./setup.ts";
import type { BlockedNotice, Methods, Result, SwitchNotice } from "./types.ts";

export default Plugin.define({
    id: "fallback.tui",
    setup(ctx) {
        const client = ctx.client.rpc(rpc);
        const { dialog, router } = ctx.ui;
        async function run(action: "init" | "edit" | "show" | "reset") {
            const route = router.current();
            const sessionID = route.type === "session" ? route.sessionID : undefined;
            const session = sessionID ? ctx.data.session.get(sessionID) : undefined;
            const location = session?.location || ctx.location || ctx.data.location.default();
            async function call<K extends keyof Methods>(method: K, input: Methods[K]["input"]) {
                const result = (await client[method](input, { location })) as Result<Methods[K]["output"]>;
                if ("error" in result) throw new Error(result.error);
                return result;
            }
            try {
                if (action === "init" || action === "edit") {
                    const result = await configure(dialog, await call("read", {}), action, session?.agent);
                    if (!result) return;
                    await call("save", result.input);
                    return await dialog.alert({ title: "Fallback", message: result.message });
                }
                if (action === "reset") {
                    if (!sessionID) throw new Error("Open a session before resetting its model.");
                    const result = await call("reset", { sessionID });
                    return await dialog.alert({
                        title: "Fallback",
                        message: `Restored ${result.selected || "the preferred model"}.`,
                    });
                }
                if (!sessionID) {
                    const { config } = await call("read", {});
                    return await dialog.alert({ title: "Fallback", message: JSON.stringify(config, null, 2) });
                }
                const status = await call("status", { sessionID });
                await dialog.alert({ title: "Fallback", message: statusLines(status, Date.now()).join("\n") });
            } catch (error) {
                await dialog.alert({
                    title: "Fallback",
                    message: error instanceof Error ? error.message : "RPC failed.",
                });
            }
        }
        const commands = [
            { id: "fallback.show", title: "Fallback: Show active chain", palette: true, run: () => run("show") },
            { id: "fallback.edit", title: "Fallback: Edit chains", palette: true, run: () => run("edit") },
            { id: "fallback.init", title: "Fallback: Set up a chain", palette: true, run: () => run("init") },
            {
                id: "fallback.reset",
                title: "Fallback: Reset preferred model",
                palette: true,
                run: () => run("reset"),
            },
        ] as const;
        // Keep the layer identity stable so reactive keymap consumers do not
        // rebuild command rows on every host redraw.
        const layer = { mode: "global", commands } as const;
        ctx.keymap.layer(() => layer);
        const stopBlocked = client.events.on("blocked", ({ data }) => {
            const notice = data as BlockedNotice;
            const route = router.current();
            if (route.type !== "session" || route.sessionID !== notice.sessionID) return;
            ctx.ui.toast.show({ title: "Fallback", message: notice.reason, variant: "error" });
        });
        const stopSwitched = client.events.on("switched", ({ data }) => {
            const notice = data as SwitchNotice;
            const route = router.current();
            if (route.type !== "session" || route.sessionID !== notice.sessionID) return;
            ctx.ui.toast.show({
                title: `Fallback · ${notice.agent}`,
                message: `${notice.from} → ${notice.to} · ${notice.reason}`,
                variant: notice.reason === "Cooldown ended" ? "success" : "info",
            });
        });
        return () => {
            stopBlocked();
            stopSwitched();
        };
    },
});
