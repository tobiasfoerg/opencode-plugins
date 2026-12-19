import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import type { BlockedNotice, Methods, Result, Rules, Settings, SwitchNotice } from "../types";
import {
    applicablePattern,
    copyBackups,
    diagnostics,
    expand,
    isDisabled,
    selectCopies,
    setDisabled,
    setupChain,
    snapshotModels,
    statusLines,
    validPattern,
    validRef,
    visibleAgents,
    type Guide,
} from "./setup";

export default plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Servers = ctx.GetService("Servers");
    const Sessions = ctx.GetService("Sessions");
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const System = ctx.GetService("System");
    const Notifications = ctx.GetService("Notifications");
    const changed = ctx.CreateSignal();
    const seconds = ctx.CreateEditor("");
    const id = "fallback";
    const title = "Fallback";
    const unavailable = "Could not reach Fallback. Check the plugin on the selected server and reload.";
    const current = () => Servers.Current() || "local";
    const base = (ref: string) => ref.split("#")[0];
    let server = "";
    let state: Settings | undefined;
    let scope: "agents" | "providers" | "patterns" = "agents";
    let name = "";
    let provider = "";
    let model = "";
    let variant = "";
    let overriding = false;
    let busy = false;
    let dirty = false;
    let error = "";
    let request = 0;
    const guide: Guide = {
        select: (title, options, value) => Dialog.SelectAsync({ title, options, value, placeholder: "Search…" }),
        confirm: (title, body) =>
            Dialog.ConfirmAsync({ title, body: `Server: ${server || current()}\n${body}`, confirmLabel: "Save" }),
    };
    seconds.Changed.Connect(() => {
        if (!busy && state && Server.CanWrite()) edit();
    });

    Server.OnEvent<SwitchNotice | BlockedNotice>("rpc.fallback.", { server: "*" }).Connect((event) => {
        const notice = event.data;
        const session = Sessions.Routed();
        if (
            !notice ||
            !session ||
            session.id !== notice.sessionID ||
            session.serverId !== event.serverId ||
            session.serverId !== current()
        )
            return;
        if (event.type === "rpc.fallback.blocked") return Toast.Error(notice.reason);
        if (event.type !== "rpc.fallback.switched" || !("to" in notice)) return;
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
        const res = await Server.RpcAsync<{ output: Result<Methods[K]["output"]> }>(id, method, input, options);
        if (!res.ok || !res.json) throw new Error(unavailable);
        const data = res.json.output;
        if (!data) throw new Error(unavailable);
        if ("error" in data) throw new Error(data.error);
        return data;
    }

    function targets() {
        if (!state) return [];
        const known =
            scope === "agents"
                ? visibleAgents(state)
                : scope === "providers"
                  ? state.models.map((m) => m.providerID)
                  : [];
        return [...new Set([...Object.keys(state.config[scope] || {}), ...known])];
    }

    function resetPicker() {
        provider = model = variant = "";
        overriding = false;
    }

    function showSettings(result: Settings) {
        state = result;
        dirty = false;
        const choices = targets();
        if (!choices.includes(name)) name = choices[0] || "";
        resetPicker();
        seconds.SetText(String(result.config.cooldownSeconds));
    }

    function edit() {
        dirty = true;
        error = "";
        changed.Fire();
    }

    function load(save: boolean) {
        const target = current();
        if (busy || (save && (!state || server !== target || !Server.CanWrite()))) return;
        if (save && state) {
            const text = seconds.Text().trim();
            if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 86400) {
                error = "Enter a cooldown from 1 to 86400 seconds.";
                changed.Fire();
                return;
            }
            state.config.cooldownSeconds = Number(text);
        }
        const input = save && state ? { revision: state.revision, config: state.config } : undefined;
        const session = Sessions.Routed();
        const directory = session && session.serverId === target ? session.directory : "";
        const token = ++request;
        if (server !== target) state = undefined;
        server = target;
        busy = true;
        error = "";
        changed.Fire();
        task.spawn(async () => {
            try {
                const result = input
                    ? await rpc("save", input, target, directory)
                    : await rpc("read", {}, target, directory);
                if (token !== request) return;
                if (!result.config || !Array.isArray(result.models) || !Array.isArray(result.agents))
                    throw new Error(unavailable);
                showSettings(result);
                if (save) Toast.Success("Fallback settings saved", target);
            } catch (e) {
                if (token === request) error = e instanceof Error ? e.message : unavailable;
            } finally {
                if (token === request) {
                    busy = false;
                    changed.Fire();
                }
            }
        });
    }

    async function reload() {
        if (dirty && !(await Dialog.ConfirmAsync({ title: "Discard unsaved chains?", confirmLabel: "Reload" }))) return;
        if (server !== current()) {
            state = undefined;
            dirty = false;
        }
        load(false);
    }

    async function init() {
        if (busy) return;
        if (dirty) {
            Toast.Info("Save or discard your pending edits before starting setup.");
            return;
        }
        if (!Server.CanWrite()) {
            Toast.Info("This connection is read-only.");
            return;
        }
        const target = current();
        const session = Sessions.Routed();
        const routed = session?.serverId === target ? session : undefined;
        const directory = routed?.directory || "";
        const token = ++request;
        busy = true;
        changed.Fire();
        try {
            const settings = await rpc("read", {}, target, directory);
            const result = await setupChain(settings, routed?.agent, {
                select: guide.select,
                confirm: (title, body) =>
                    Dialog.ConfirmAsync({ title, body: `Server: ${target}\n${body}`, confirmLabel: "Save" }),
            });
            if (!result) return;
            if (token !== request || target !== current() || !Server.CanWrite()) {
                throw new Error("The server connection changed. Run /fallback init again.");
            }
            const saved = await rpc("save", result.input, target, directory);
            if (token !== request) return;
            server = target;
            scope = result.scope;
            name = result.name;
            error = "";
            showSettings(saved);
            Toast.Success(result.count > 1 ? `Saved ${result.count} chains` : `Saved the chain for ${name}`, target);
        } catch (e) {
            Toast.Error(e instanceof Error ? e.message : unavailable);
        } finally {
            if (token === request) {
                busy = false;
                changed.Fire();
            }
        }
    }

    function page(v: View, active: string) {
        const mismatch = active !== server;
        const disabled = busy || mismatch || !Server.CanWrite();
        const button = (key: string, text: string, run: () => void | Promise<void>, off = false) =>
            ui.button({
                key,
                text,
                size: "small",
                variant: key === "save" ? "primary" : "neutral",
                disabled: busy || off || (key !== "reload" && disabled),
                onPress: v.Handler(() => {
                    if (!busy && !off && (key === "reload" || !disabled)) return run();
                }),
            });
        const row = (key: string, children: UiNode[]) =>
            ui.row({ key, w: "full", gap: 6, align: "center", wrap: true }, children);
        const hint = (text: string) => ui.text(text, { size: 12, color: "text-weak", wrap: true });
        const select = (
            key: string,
            label: string,
            value: string,
            options: (string | UiSelectOption)[],
            apply: (next: string) => void,
        ) =>
            ui.select({
                key,
                label,
                value,
                placeholder: label,
                w: "full",
                maxW: 330,
                options: options.map((item) => (typeof item === "string" ? { label: item, value: item } : item)),
                disabled: disabled || !options.length,
                onChange: v.Handler((event) => {
                    if (busy || disabled || typeof event.value !== "string") return;
                    apply(event.value);
                    changed.Fire();
                }),
            });
        const items: UiNode[] = [
            row("toolbar", [
                ui.text(`Server: ${server}`, { weight: "semibold", wrap: true }),
                button("reload", "Reload", reload),
                button("save", "Save changes", () => load(true), mismatch || !dirty || !Server.CanWrite()),
                hint(busy ? "Working…" : dirty ? "Unsaved changes" : ""),
            ]),
        ];
        if (mismatch) items.push(hint("The active server changed. Switch back to save, or reload for the new server."));
        if (!Server.CanWrite()) items.push(hint("This connection is read-only."));
        if (error) items.push(ui.text(error, { color: "status-danger", wrap: true }));
        if (!state || mismatch) return ui.col({ gap: 10, w: "full" }, items);

        const config = state.config;
        items.push(button("init", "Review suggested chains", init, dirty));
        const rules: Rules = config[scope] ?? {};
        const version = changed.Version();
        const stillEditing = () => !busy && changed.Version() === version && current() === server && Server.CanWrite();
        const storedChain = Array.isArray(rules[name]) ? rules[name] : [];
        const primary = scope === "agents" ? state.agentModels?.[name] : undefined;
        const origin = primary?.split("/")[0];
        const pattern = scope === "agents" && primary ? applicablePattern(config, primary) : undefined;
        const inherited =
            !storedChain.length &&
            origin &&
            (pattern && primary
                ? [primary, ...(config.patterns?.[pattern] || []).filter((r) => base(r) !== base(primary))]
                : config.providers[origin]);
        const chain = storedChain.length ? storedChain : primary && validRef(primary, state.models) ? [primary] : [];
        function setChain(entries: string[]) {
            if (!name || busy) return;
            if (entries.length) {
                if (scope === "patterns") config.patterns = rules;
                rules[name] = entries;
            } else {
                delete rules[name];
                overriding = false;
                setDisabled(config, scope, name, false);
                if (scope === "patterns" && !Object.keys(rules).length) delete config.patterns;
            }
            edit();
        }
        function move(i: number, offset: number) {
            const copy = chain.slice();
            copy.splice(i + offset, 0, ...copy.splice(i, 1));
            setChain(copy);
        }
        items.push(
            hint(
                "Applies to all projects on this server. A manual selection goes first. Agent rules take priority over patterns and provider defaults.",
            ),
            row("target", [
                select(
                    "scope",
                    "Rule type",
                    scope,
                    [
                        { value: "agents", label: "Agent" },
                        { value: "providers", label: "Provider default" },
                        { value: "patterns", label: "Model pattern" },
                    ],
                    (value) => {
                        scope = value === "agents" || value === "patterns" ? value : "providers";
                        name = targets()[0] || "";
                        resetPicker();
                    },
                ),
                select(
                    "name",
                    "Choose a rule",
                    name,
                    (scope === "agents"
                        ? [...new Set([...visibleAgents(state), ...Object.keys(config.agents)])]
                        : [...new Set([...targets(), ...(name ? [name] : [])])]
                    ).map((value) => ({
                        value,
                        label:
                            value +
                            (Array.isArray(rules[value]) ? ` (${rules[value].length})` : "") +
                            (isDisabled(config, scope, value) ? " · Disabled" : ""),
                    })),
                    (value) => {
                        name = value;
                        resetPicker();
                    },
                ),
            ]),
        );
        if (scope === "patterns") {
            const matchesForPattern = name && validPattern(name) ? expand(name, state.models) : [];
            items.push(
                hint(
                    "Source patterns include future matches. Each matching model keeps its variant and uses only the saved backups.",
                ),
                button("new-pattern", "New model pattern", async () => {
                    const entered = (
                        await Dialog.PromptAsync({ title: "Source model pattern", placeholder: "openai/* or */*free" })
                    )?.trim();
                    if (!entered || !stillEditing()) return;
                    if (!validPattern(entered)) {
                        Toast.Error("Use provider/model with * wildcards and no variant.");
                        return;
                    }
                    name = entered;
                    resetPicker();
                    changed.Fire();
                }),
            );
            if (name)
                items.push(
                    hint(
                        `${matchesForPattern.length} matching model${matchesForPattern.length === 1 ? "" : "s"}: ${matchesForPattern.join(", ") || "none"}`,
                    ),
                );
            if (storedChain.length)
                items.push(
                    button("rename-pattern", "Edit source pattern", async () => {
                        const entered = (
                            await Dialog.PromptAsync({ title: "Edit source pattern", initial: name })
                        )?.trim();
                        if (!entered || entered === name || !stillEditing()) return;
                        if (!validPattern(entered)) {
                            error = "Enter a valid model pattern.";
                            changed.Fire();
                            return;
                        }
                        if (Object.hasOwn(rules, entered)) {
                            error = "That model pattern already exists.";
                            changed.Fire();
                            return;
                        }
                        const chain = rules[name];
                        delete rules[name];
                        rules[entered] = chain;
                        const wasDisabled = isDisabled(config, "patterns", name);
                        setDisabled(config, "patterns", name, false);
                        setDisabled(config, "patterns", entered, wasDisabled);
                        name = entered;
                        edit();
                    }),
                );
        }
        if (inherited && origin) {
            const inheritedScope = pattern ? "patterns" : "providers";
            const inheritedName = pattern || origin;
            const paused = isDisabled(config, inheritedScope, inheritedName);
            items.push(
                hint(
                    `${pattern ? `Pattern ${pattern}` : `${origin} default`}${paused ? " (disabled)" : ""}: ${inherited.join(" → ")}`,
                ),
                hint(`An agent rule replaces this entire inherited chain for ${name}.`),
            );
            if (!overriding)
                items.push(
                    button("override", pattern ? "Override model pattern" : "Override provider default", () => {
                        overriding = true;
                        changed.Fire();
                    }),
                );
        }
        if (scope === "agents" && !storedChain.length && chain.length && !inherited) {
            const copies = new Map<string, string[]>();
            for (const [source, entries] of Object.entries(config.agents)) {
                if (isDisabled(config, "agents", source)) continue;
                const copied = copyBackups(state, entries, [name]).agents[name];
                if (copied) copies.set(source, copied);
            }
            if (copies.size)
                items.push(
                    select(
                        "copy-source",
                        "Copy backups from…",
                        "",
                        [...copies].map(([value, refs]) => ({
                            value,
                            label: `${value} · ${refs.slice(1).join(" → ")}`,
                        })),
                        (value) => {
                            const refs = copies.get(value);
                            if (refs) setChain(refs);
                        },
                    ),
                );
        } else if (scope === "agents" && storedChain.length > 1 && !isDisabled(config, scope, name)) {
            items.push(
                button("apply", "Apply backups to other agents", async () => {
                    if (!state) return;
                    const draft = state;
                    const version = changed.Version();
                    try {
                        const copies = await selectCopies(draft, storedChain, guide);
                        if (
                            !copies ||
                            state !== draft ||
                            current() !== server ||
                            !Server.CanWrite() ||
                            changed.Version() !== version
                        )
                            return;
                        Object.assign(config.agents, copies);
                        edit();
                        Toast.Info(`Added backups to draft: ${Object.keys(copies).join(", ")}`);
                    } catch (e) {
                        Toast.Error(e instanceof Error ? e.message : unavailable);
                    }
                }),
            );
        }
        if (storedChain.length) {
            const paused = isDisabled(config, scope, name);
            items.push(
                row("rule-state", [
                    hint(
                        paused
                            ? scope === "agents"
                                ? "Automatic routing is paused, including provider defaults."
                                : "Automatic routing is paused for this rule."
                            : "Automatic routing is enabled.",
                    ),
                    button("toggle-rule", paused ? "Enable rule" : "Disable rule", () => {
                        setDisabled(config, scope, name, !paused);
                        edit();
                    }),
                ]),
            );
        }
        if (!storedChain.length && !inherited)
            items.push(
                hint(
                    scope === "agents"
                        ? "No agent rule. Provider defaults apply."
                        : scope === "patterns"
                          ? "No backup rule for this pattern."
                          : "No automatic fallback for this provider.",
                ),
            );
        for (const warning of diagnostics(chain, state.models)) items.push(hint(warning));
        const byModel = new Map(state.models.map((m) => [`${m.providerID}/${m.id}`, m]));
        if (!storedChain.length && chain.length)
            items.push(hint(`${inherited ? "Agent primary" : "Current primary"}: ${chain[0]}`));
        for (let i = 0; i < storedChain.length; i++) {
            const ref = chain[i];
            const entry = byModel.get(base(ref));
            const effort = ref.split("#")[1];
            const actions: UiNode[] = [
                button("up-" + i, "Move up", () => move(i, -1), i === 0),
                button("down-" + i, "Move down", () => move(i, 1), i === chain.length - 1),
                button("remove-" + i, "Remove", () => setChain(chain.filter((_, n) => n !== i))),
            ];
            if (entry && (entry.variants.length || effort)) {
                actions.unshift(
                    select(
                        "variant-" + i,
                        "Variant",
                        effort || "default",
                        [
                            { label: "Default variant", value: "default" },
                            ...entry.variants.filter((v) => v !== "default"),
                        ],
                        (value) => {
                            const copy = chain.slice();
                            copy[i] = base(ref) + (value === "default" ? "" : "#" + value);
                            setChain(copy);
                        },
                    ),
                );
            }
            items.push(
                ui.frame({ key: "step-" + i, w: "full", pad: 10, radius: 8, fill: "surface-1", gap: 6 }, [
                    hint(scope === "patterns" ? `Backup ${i + 1}` : i === 0 ? "Primary" : `Fallback ${i}`),
                    ui.text(ref, { weight: "semibold", wrap: true }),
                    row("actions", actions),
                ]),
            );
        }
        const providers = [...new Set(state.models.map((m) => m.providerID))].sort();
        const options = state.models
            .filter((m) => m.providerID === provider)
            .map((m) => m.id)
            .sort();
        const chosen = byModel.get(`${provider}/${model}`);
        const duplicate = chain.some((entry) => base(entry) === `${provider}/${model}`);
        const canAdd = name && (!inherited || overriding);
        if (canAdd)
            items.push(
                ui.text(scope === "patterns" || chain.length ? "Add backup" : "Choose primary", { weight: "semibold" }),
                row("pick", [
                    select("provider", "Provider", provider, providers, (value) => {
                        provider = value;
                        model = variant = "";
                    }),
                    select("model", "Model", model, options, (value) => {
                        model = value;
                        variant = "";
                    }),
                    select(
                        "variant",
                        "Variant",
                        variant,
                        [
                            { label: "Default variant", value: "" },
                            ...(chosen ? chosen.variants.filter((v) => v !== "default") : []),
                        ],
                        (value) => {
                            variant = value;
                        },
                    ),
                    button(
                        "add",
                        "Add",
                        () => {
                            setChain([...chain, `${provider}/${model}${variant ? "#" + variant : ""}`]);
                            model = variant = "";
                        },
                        !name || !chosen || duplicate || chain.length >= 16,
                    ),
                ]),
                hint(
                    duplicate
                        ? "This model is already in the chain."
                        : "Each listed provider can receive conversation context and may charge for usage.",
                ),
            );
        if (canAdd && (scope === "patterns" || chain.length)) {
            items.push(
                button(
                    "snapshot-pattern",
                    "Add backups by pattern",
                    async () => {
                        const entered = (
                            await Dialog.PromptAsync({ title: "Match backups", placeholder: "*/*free" })
                        )?.trim();
                        if (!entered || !state || !stillEditing()) return;
                        const remaining = state.models.filter(
                            (m) => !chain.some((ref) => base(ref) === `${m.providerID}/${m.id}`),
                        );
                        try {
                            const refs = await snapshotModels(guide, entered, remaining, 16 - chain.length);
                            if (!refs.length || !stillEditing()) return;
                            const approved = await Dialog.ConfirmAsync({
                                title: `Add backups for ${name}?`,
                                confirmLabel: "Add to draft",
                                body: `Only these exact models will be added:\n${refs.join("\n")}\nProviders may receive context and charge for usage.`,
                            });
                            if (approved && stillEditing()) setChain([...chain, ...refs]);
                        } catch (e) {
                            Toast.Error(e instanceof Error ? e.message : unavailable);
                        }
                    },
                    chain.length >= 16,
                ),
            );
        }
        items.push(
            row("general", [
                ui.text("Cooldown for all chains (seconds)"),
                ui.field({ key: "seconds", editor: seconds, disabled, w: 100 }),
            ]),
        );
        return ui.col({ w: "full", gap: 12 }, items);
    }

    ctx.AddSettingsPage({
        id,
        title,
        icon: "server",
        description: "Model priorities and automatic recovery",
        entries: [
            {
                id: "fallback-cooldown",
                title: "Model fallback chains",
                keywords: "agent provider model variant cooldown retry",
            },
        ],
        render(v) {
            const active = current();
            if (active !== server && !dirty) {
                request++;
                busy = false;
                state = undefined;
                load(false);
            }
            return v.Memo("chains", `${active}|${changed.Version()}|${Server.CanWrite()}`, () => page(v, active));
        },
    });

    function open() {
        Layout.OpenSettings(id);
        if (!busy && !dirty) load(false);
    }
    async function show() {
        const session = Sessions.Routed();
        if (!session) return open();
        try {
            const result = await rpc("status", { sessionID: session.id }, session.serverId, session.directory);
            const lines = statusLines(result, System.Now());
            await Dialog.AlertAsync({ title, body: lines.join("\n") });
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
    ctx.AddCommand({ id: "show", title: "Fallback: Show active chain", run: show });
    ctx.AddCommand({ id: "reset", title: "Fallback: Reset preferred model", run: reset });
    ctx.AddCommand({ id: "edit", title: "Fallback: Edit chains", run: open });
    ctx.AddCommand({ id: "init", title: "Fallback: Set up a chain", run: init });
});
