import plugin from "@opencode/plugin";
import ui from "@opencode/ui";
import type { Save, Settings } from "./types";
import { connect, unavailable } from "./gui-client";
import {
    copySources,
    diagnosticsFor,
    expandFor,
    isDisabled,
    modelIndexFor,
    modelsForProvider,
    providersFor,
    selectCopies,
    setDisabled,
    setupChain,
    snapshotModels,
    validPattern,
    type Guide,
} from "./setup";
import {
    base,
    hasOverrides,
    hasSettingSource,
    isLegacy,
    ruleDetails,
    settingKey,
    sourceFor,
    sourcesFor,
    targets,
    updateChain,
    type SettingSource,
} from "./gui-rules";
import { registerReports } from "./gui-reports";

export default plugin.defineWindow((ctx) => {
    const { Server, Sessions, current, rpc, show, reset } = connect(ctx, open);
    const Layout = ctx.GetService("Layout");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const changed = ctx.CreateSignal();
    const seconds = ctx.CreateEditor("");
    const id = "fallback";
    const title = "Fallback";
    let server = "";
    let state: Settings | undefined;
    let loadedConfig: Settings["config"] | undefined;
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
    let cooldownEdits = 0;
    seconds.Changed.Connect(() => {
        if (busy || !state || !Server.CanWrite()) return;
        cooldownEdits++;
        // The first edit enables Save and marks the draft dirty. Later
        // keystrokes update the host editor in place; reading Text() when
        // saving picks up the latest value without rebuilding the page.
        if (!dirty || error) edit();
    });

    function resetPicker() {
        provider = model = variant = "";
        overriding = false;
    }

    function copyConfig(config: Settings["config"]): Settings["config"] {
        return JSON.parse(JSON.stringify(config)) as Settings["config"];
    }

    function showSettings(result: Settings) {
        state = result;
        loadedConfig = copyConfig(result.config);
        dirty = false;
        const choices = targets(state, scope);
        if (!choices.includes(name)) name = choices[0] || "";
        resetPicker();
        seconds.SetText(String(result.config.cooldownSeconds));
    }

    function edit() {
        dirty = true;
        error = "";
        changed.Fire();
    }

    function sourceText(
        source: SettingSource,
        flags: { disabled?: boolean; removed?: boolean; legacy?: boolean } = {},
    ) {
        const label = source === "ui" ? "UI override" : source === "options" ? "Plugin options" : "Default";
        return (
            `Source: ${label}` +
            (flags.legacy ? " · legacy complete snapshot" : "") +
            (flags.disabled ? " · disabled" : "") +
            (flags.removed ? " · deleted rule" : "")
        );
    }

    function ruleLabel(targetScope: "agents" | "providers" | "patterns", targetName: string) {
        return targetScope === "agents"
            ? `agent ${targetName}`
            : targetScope === "providers"
              ? `provider default ${targetName}`
              : `model pattern ${targetName}`;
    }

    async function performReset(
        reset: true | string[],
        title: string,
        body: string,
        confirmLabel: string,
        success: string,
    ) {
        const target = current();
        const draft = state;
        if (busy || dirty || !draft || server !== target || !Server.CanWrite()) return;
        const version = changed.Version();
        const edits = cooldownEdits;
        const capturedScope = scope;
        const capturedName = name;
        const tokenBefore = request;
        const unedited = copyConfig(loadedConfig ?? draft.config);
        const stillEditing = () =>
            !busy &&
            state === draft &&
            !dirty &&
            changed.Version() === version &&
            cooldownEdits === edits &&
            current() === target &&
            server === target &&
            scope === capturedScope &&
            name === capturedName &&
            Server.CanWrite() &&
            request === tokenBefore;
        const confirmed = await Dialog.ConfirmAsync({
            title,
            body: `Server: ${target}\n${body}`,
            confirmLabel,
            destructive: true,
        });
        if (!confirmed || !stillEditing()) return;
        const session = Sessions.Routed();
        const directory = session && session.serverId === target ? session.directory : "";
        const input: Save = {
            revision: draft.revision,
            config: unedited,
            resetOverrides: reset,
        };
        const token = ++request;
        busy = true;
        error = "";
        changed.Fire();
        task.spawn(async () => {
            try {
                const result = await rpc("save", input, target, directory);
                if (token !== request) return;
                if (!result.config || !Array.isArray(result.models) || !Array.isArray(result.agents))
                    throw new Error(unavailable);
                showSettings(result);
                Toast.Success(success, target);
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
        if (server !== target) {
            state = undefined;
            loadedConfig = undefined;
        }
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
            loadedConfig = undefined;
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
        const legacy = isLegacy(state);
        if (sourcesFor(state) !== undefined || legacy) {
            items.push(
                row("override-actions", [
                    button(
                        "reset-all",
                        "Reset all routing overrides",
                        () =>
                            performReset(
                                true,
                                "Reset all routing overrides?",
                                "Reset all saved routing overrides for this server? Every rule and the shared cooldown will use plugin options or the built-in default instead.",
                                "Reset all overrides",
                                "Routing overrides reset",
                            ),
                        dirty || !hasOverrides(state),
                    ),
                    ...(legacy
                        ? [
                              hint(
                                  "Legacy complete snapshot shadowing plugin options: reset all routing overrides to use plugin options and defaults.",
                              ),
                          ]
                        : []),
                ]),
            );
        }
        const { rules, storedChain, origin, pattern, inherited, chain } = ruleDetails(state, scope, name);
        const version = changed.Version();
        function guardDialog() {
            const edits = cooldownEdits;
            return () =>
                !busy &&
                edits === cooldownEdits &&
                changed.Version() === version &&
                current() === server &&
                Server.CanWrite();
        }
        function setChain(entries: string[]) {
            if (!name || busy) return;
            updateChain(config, scope, name, rules, entries);
            if (!entries.length) overriding = false;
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
                        name = targets(state, scope)[0] || "";
                        resetPicker();
                    },
                ),
                select(
                    "name",
                    "Choose a rule",
                    name,
                    [...new Set([...targets(state, scope), ...(name ? [name] : [])])].map((value) => {
                        const key = settingKey(scope, value);
                        const deleted =
                            !Array.isArray(rules[value]) &&
                            sourceFor(state, key) === "ui" &&
                            hasSettingSource(state, key);
                        return {
                            value,
                            label:
                                value +
                                (Array.isArray(rules[value]) ? ` (${rules[value].length})` : "") +
                                (isDisabled(config, scope, value) ? " · Disabled" : "") +
                                (deleted ? " · Deleted" : ""),
                        };
                    }),
                    (value) => {
                        name = value;
                        resetPicker();
                    },
                ),
            ]),
        );
        if (name) {
            const key = settingKey(scope, name);
            const ruleSource = sourceFor(state, key);
            if (ruleSource) {
                const removed = !storedChain.length && ruleSource === "ui" && hasSettingSource(state, key);
                const paused = storedChain.length > 0 && isDisabled(config, scope, name);
                items.push(
                    row("rule-source", [
                        hint(sourceText(ruleSource, { disabled: paused, removed, legacy })),
                        ...(ruleSource === "ui"
                            ? [
                                  button(
                                      "reset-rule",
                                      "Reset rule override",
                                      () =>
                                          performReset(
                                              [key],
                                              `Reset ${ruleLabel(scope, name)} override?`,
                                              `Reset the saved ${ruleLabel(scope, name)} override for this server? This rule will use plugin options or the built-in default instead.`,
                                              "Reset override",
                                              `Reset ${ruleLabel(scope, name)} override`,
                                          ),
                                      dirty,
                                  ),
                              ]
                            : []),
                    ]),
                );
            }
        }
        if (scope === "patterns") {
            const matchesForPattern = name && validPattern(name) ? expandFor(state, name) : [];
            items.push(
                hint(
                    "Source patterns include future matches. Each matching model keeps its variant and uses only the saved backups.",
                ),
                button("new-pattern", "New model pattern", async () => {
                    const stillEditing = guardDialog();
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
                        const stillEditing = guardDialog();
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
            const copies = copySources(state, name);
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
                    const stillEditing = guardDialog();
                    try {
                        const copies = await selectCopies(draft, storedChain, guide);
                        if (!copies || state !== draft || !stillEditing()) return;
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
        for (const warning of diagnosticsFor(state, chain)) items.push(hint(warning));
        const byModel = modelIndexFor(state);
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
        const providers = providersFor(state);
        const options = modelsForProvider(state, provider);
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
                        const stillEditing = guardDialog();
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
        const cooldownSource = sourceFor(state, "cooldownSeconds");
        items.push(
            row("general", [
                ui.text("Cooldown for all chains (seconds)"),
                ui.field({ key: "seconds", editor: seconds, disabled, w: 100 }),
                ...(cooldownSource
                    ? [
                          hint(sourceText(cooldownSource, { legacy })),
                          ...(cooldownSource === "ui"
                              ? [
                                    button(
                                        "reset-cooldown",
                                        "Reset cooldown override",
                                        () =>
                                            performReset(
                                                ["cooldownSeconds"],
                                                "Reset cooldown override?",
                                                "Reset the saved shared cooldown override for this server? The cooldown will use plugin options or the built-in default instead.",
                                                "Reset override",
                                                "Cooldown override reset",
                                            ),
                                        dirty,
                                    ),
                                ]
                              : []),
                      ]
                    : []),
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
                loadedConfig = undefined;
                load(false);
            }
            return v.Memo("chains", `${active}|${changed.Version()}|${Server.CanWrite()}`, () => page(v, active));
        },
    });

    function open() {
        Layout.OpenSettings(id);
        if (!busy && !dirty) load(false);
    }
    ctx.AddCommand({ id: "show", title: "Fallback: Show active chain", run: show });
    ctx.AddCommand({ id: "reset", title: "Fallback: Reset preferred model", run: reset });
    ctx.AddCommand({ id: "edit", title: "Fallback: Edit chains", run: open });
    ctx.AddCommand({ id: "init", title: "Fallback: Set up a chain", run: init });
    registerReports(ctx, { rpc, current, Server, Sessions });
});
