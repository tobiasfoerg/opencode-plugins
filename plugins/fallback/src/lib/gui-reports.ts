import ui from "@opencode/ui";
import { unavailable, type connect } from "./gui-client.ts";
import type { Report, ReportChange, ReportOverrideKey, ReportQuery, ReportSource } from "./report-types.ts";
import { reportCSV, reportJSON, reportText, type Section } from "./report-view.ts";

type Range = NonNullable<ReportQuery["range"]>;
type Scope = NonNullable<ReportQuery["scope"]>;

type ReportServices = Pick<ReturnType<typeof connect>, "rpc" | "current" | "Server" | "Sessions">;
type ReportSession = NonNullable<ReturnType<ReportServices["Sessions"]["Routed"]>>;

const pageId = "fallback-reports";
const sections: Section[] = ["Overview", "Models", "Agents", "Fallbacks"];

function projectKeyFor(session: ReportSession) {
    const project = session.projectId || "";
    const directory = session.directory || "";
    return project || directory ? `${project}|${directory}` : session.id;
}

function sourceLabel(source: ReportSource | undefined) {
    if (source === "override") return "Project override";
    if (source === "options") return "Plugin options";
    return "Built-in default";
}

function parseDay(text: string, end: boolean) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
    if (!match) return undefined;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = end ? new Date(year, month - 1, day, 23, 59, 59, 999) : new Date(year, month - 1, day, 0, 0, 0, 0);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return undefined;
    return date.getTime();
}

export function registerReports(ctx: WindowContext, services: ReportServices) {
    const { rpc, current, Server, Sessions } = services;
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    const Workspace = ctx.GetService("Workspace");
    const Layout = ctx.GetService("Layout");
    const changed = ctx.CreateSignal();
    const fromEditor = ctx.CreateEditor("");
    const toEditor = ctx.CreateEditor("");
    const retentionEditor = ctx.CreateEditor("");

    let server = "";
    let lastContext = "";
    let section: Section = "Overview";
    let scope: Scope = "session";
    let projectKey = "";
    let range: Range = "7d";
    let report: Report | undefined;
    let busy = false;
    let dialogOpen = false;
    let error = "";
    let request = 0;
    let syncingRetention = false;
    let retentionDirty = false;

    function routedFor(target: string) {
        const session = Sessions.Routed();
        return session && session.serverId === target ? session : undefined;
    }

    function contextKey(target: string) {
        const routed = routedFor(target);
        return routed ? `${target}|${routed.id}|${routed.directory || ""}` : target;
    }

    function projectsFor(target: string) {
        const listed = Sessions.List({ server: target });
        const routed = routedFor(target);
        const seen = new Map<string, { key: string; label: string; session: ReportSession }>();
        const missing = routed && !listed.some((s) => s.id === routed.id && s.serverId === target);
        const sessions = [...listed, ...(missing ? [routed] : [])]
            .filter((session) => session && session.serverId === target)
            .sort((a, b) => a.id.localeCompare(b.id));
        for (const session of sessions) {
            const key = projectKeyFor(session);
            if (seen.has(key)) continue;
            const label = session.directory || session.projectId || session.id;
            seen.set(key, { key, label, session });
        }
        return [...seen.values()].sort((a, b) => a.label.localeCompare(b.label));
    }

    function contextFor(target: string) {
        if (scope === "project") {
            const project = projectsFor(target).find((item) => item.key === projectKey);
            return project ? { session: project.session, directory: project.session.directory || "" } : undefined;
        }
        const routed = routedFor(target);
        return routed ? { session: routed, directory: routed.directory || "" } : undefined;
    }

    function applyReport(result: Report) {
        report = result;
        const text = String(result.days);
        if (retentionEditor.Text() !== text) {
            syncingRetention = true;
            try {
                retentionEditor.SetText(text);
            } finally {
                syncingRetention = false;
            }
        }
        retentionDirty = false;
    }

    function loadReport() {
        const target = current();
        if (server !== target) {
            projectKey = "";
            retentionDirty = false;
        }
        server = target;
        lastContext = contextKey(target);
        const token = ++request;
        const context = contextFor(target);
        report = undefined;
        busy = false;
        error = "";
        if (!context) {
            changed.Fire();
            return;
        }
        let query: ReportQuery = { sessionID: context.session.id, scope, range };
        if (range === "custom") {
            const from = parseDay(fromEditor.Text(), false);
            const to = parseDay(toEditor.Text(), true);
            if (from === undefined || to === undefined || from > to) {
                if (from !== undefined && to !== undefined) error = "From must be on or before To.";
                changed.Fire();
                return;
            }
            query = { ...query, from, to: to + 1 };
        }
        busy = true;
        changed.Fire();
        const directory = context.directory;
        task.spawn(async () => {
            try {
                const result = await rpc("report", query, target, directory);
                if (token !== request) return;
                if (current() !== target) return;
                applyReport(result);
            } catch (e) {
                if (token === request) {
                    report = undefined;
                    error = e instanceof Error ? e.message : unavailable;
                }
            } finally {
                if (token === request) {
                    busy = false;
                    changed.Fire();
                }
            }
        });
    }

    async function mutate(change: Omit<ReportChange, "sessionID">, success?: string) {
        const target = current();
        const context = contextFor(target);
        if (!context || busy || dialogOpen) return;
        if (!Server.CanWrite()) {
            Toast.Info("This connection is read-only.");
            return;
        }
        const input = { sessionID: context.session.id, ...change };
        const resetsOverrides = change.resetOverrides !== undefined;
        if (change.enabled || change.clear || resetsOverrides) {
            const project = context.directory || target;
            const reset = resetsOverrides
                ? change.resetOverrides === true
                    ? (["enabled", "days"] as ReportOverrideKey[])
                    : (change.resetOverrides as string[]).filter(
                          (name): name is ReportOverrideKey => name === "enabled" || name === "days",
                      )
                : [];
            const resetEnabled = reset.includes("enabled");
            const resetDays = reset.includes("days");
            const allOverrides = resetEnabled && resetDays;
            dialogOpen = true;
            const confirmed = await Dialog.ConfirmAsync(
                change.clear
                    ? {
                          title: "Clear collected events?",
                          body: `Delete all stored Fallback report events for project ${project} on ${target}? This cannot be undone.`,
                          confirmLabel: "Clear events",
                          destructive: true,
                      }
                    : resetsOverrides
                      ? {
                            title: allOverrides
                                ? "Reset all Reports overrides?"
                                : resetEnabled
                                  ? "Reset collection override?"
                                  : "Reset retention override?",
                            body: `${[
                                resetEnabled
                                    ? "Collection will follow plugin options or built-in defaults instead of this project override. This may resume collection."
                                    : "",
                                resetDays
                                    ? "Retention will follow plugin options or built-in defaults instead of this project override."
                                    : "",
                            ]
                                .filter(Boolean)
                                .join(" ")} For project ${project} on ${target}. Report history is not cleared.`,
                            confirmLabel: allOverrides
                                ? "Reset all overrides"
                                : resetEnabled
                                  ? "Reset collection override"
                                  : "Reset retention override",
                            destructive: true,
                        }
                      : {
                            title: "Enable project collection?",
                            body: `Resume local usage and fallback reports for project ${project} on ${target}? Only future events will be recorded.`,
                            confirmLabel: "Enable collection",
                        },
            ).finally(() => {
                dialogOpen = false;
            });
            const again = current() === target ? contextFor(target) : undefined;
            if (
                !confirmed ||
                busy ||
                !Server.CanWrite() ||
                again?.session.id !== input.sessionID ||
                again.directory !== context.directory
            )
                return;
        }
        const token = ++request;
        const directory = context.directory;
        busy = true;
        error = "";
        changed.Fire();
        task.spawn(async () => {
            try {
                await rpc("reportChange", input, target, directory);
                if (token !== request) return;
                if (current() !== target) return;
                if (success) Toast.Success(success, target);
                loadReport();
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

    function saveRetention() {
        if (busy) return;
        const text = retentionEditor.Text().trim();
        if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 90) {
            error = "Enter a retention period from 1 to 90 days.";
            changed.Fire();
            return;
        }
        return mutate({ days: Number(text) }, "Retention updated");
    }

    async function exportReport(format: "csv" | "json") {
        if (!report || busy || dialogOpen) return;
        const content = format === "csv" ? reportCSV(report) : reportJSON(report);
        dialogOpen = true;
        try {
            const saved = await Workspace.SaveFileAsAsync(`fallback-report-${report.scope}.${format}`, content);
            if (saved) Toast.Success(`${format.toUpperCase()} report exported`);
        } catch (e) {
            Toast.Error(e instanceof Error ? e.message : `Could not export the ${format.toUpperCase()} report.`);
        } finally {
            dialogOpen = false;
        }
    }

    function onRetentionChanged() {
        if (busy || syncingRetention || !report) return;
        retentionDirty = true;
        error = "";
        changed.Fire();
    }

    retentionEditor.Changed.Connect(onRetentionChanged);
    for (const editor of [fromEditor, toEditor])
        editor.Changed.Connect(() => {
            if (range === "custom") {
                report = undefined;
                error = "";
                changed.Fire();
            }
        });

    function page(v: View, active: string) {
        const writable = Server.CanWrite();
        const context = contextFor(active);
        const projects = scope === "project" ? projectsFor(active) : [];
        const canExport = typeof Workspace?.SaveFileAsAsync === "function";
        const disabled = busy;
        const customHint =
            range === "custom" &&
            context &&
            (parseDay(fromEditor.Text(), false) === undefined || parseDay(toEditor.Text(), true) === undefined)
                ? "Enter From and To dates as YYYY-MM-DD."
                : "";
        const contextHint = !context
            ? scope === "project"
                ? projects.length
                    ? "Choose a project to view its report."
                    : "No projects are available on this server."
                : "Open a session on this server to view its report."
            : "";
        const reportDisabled = busy || !report || !context || !writable;

        const row = (key: string, children: UiNode[]) =>
            ui.row({ key, w: "full", gap: 6, align: "center", wrap: true }, children);
        const hint = (text: string) => ui.text(text, { size: 12, color: "text-weak", wrap: true });
        const button = (
            key: string,
            text: string,
            run: () => void | Promise<void>,
            off = false,
            variant: "primary" | "neutral" | "danger" = "neutral",
        ) =>
            ui.button({
                key,
                text,
                size: "small",
                variant,
                disabled: disabled || off,
                onPress: v.Handler(() => {
                    if (!disabled && !off) return run();
                }),
            });
        const select = (
            key: string,
            label: string,
            value: string,
            options: (string | UiSelectOption)[],
            apply: (next: string) => void,
            off = false,
        ) =>
            ui.select({
                key,
                label,
                value,
                placeholder: label,
                w: "full",
                maxW: 260,
                options: options.map((item) => (typeof item === "string" ? { label: item, value: item } : item)),
                disabled: disabled || off || !options.length,
                onChange: v.Handler((event) => {
                    if (disabled || off || typeof event.value !== "string") return;
                    apply(event.value);
                }),
            });

        const items: UiNode[] = [
            row("report-toolbar", [
                ui.text(`Server: ${active}`, { weight: "semibold", wrap: true }),
                button("report-reload", "Reload", loadReport),
                hint(busy ? "Loading report…" : retentionDirty ? "Retention changes are not saved." : ""),
            ]),
        ];
        if (!writable) items.push(hint("This connection is read-only. Reports remain available."));
        if (error) items.push(ui.text(error, { color: "status-danger", wrap: true }));

        items.push(
            row("report-filters", [
                select(
                    "report-scope",
                    "Scope",
                    scope,
                    [
                        { value: "session", label: "Session" },
                        { value: "project", label: "Project" },
                    ],
                    (value) => {
                        scope = value === "project" ? "project" : "session";
                        report = undefined;
                        error = "";
                        loadReport();
                    },
                ),
                ...(scope === "project"
                    ? [
                          select(
                              "report-project",
                              "Project",
                              projectKey,
                              projects.map((project) => ({ value: project.key, label: project.label })),
                              (value) => {
                                  projectKey = value;
                                  report = undefined;
                                  error = "";
                                  loadReport();
                              },
                          ),
                      ]
                    : []),
                select(
                    "report-range",
                    "Range",
                    range,
                    [
                        { value: "today", label: "Today" },
                        { value: "7d", label: "Last 7 days" },
                        { value: "30d", label: "Last 30 days" },
                        { value: "custom", label: "Custom range" },
                    ],
                    (value) => {
                        range =
                            value === "today" || value === "30d" || value === "custom" || value === "7d" ? value : "7d";
                        report = undefined;
                        error = "";
                        loadReport();
                    },
                ),
                ...(range === "custom"
                    ? [
                          ui.text("From", { size: 12, color: "text-weak" }),
                          ui.field({
                              key: "report-from",
                              editor: fromEditor,
                              disabled,
                              w: 120,
                              placeholder: "YYYY-MM-DD",
                          }),
                          ui.text("To", { size: 12, color: "text-weak" }),
                          ui.field({
                              key: "report-to",
                              editor: toEditor,
                              disabled,
                              w: 120,
                              placeholder: "YYYY-MM-DD",
                          }),
                          button("report-apply-range", "Apply range", loadReport, !context),
                      ]
                    : []),
            ]),
        );
        if (contextHint) items.push(hint(contextHint));
        if (customHint) items.push(hint(customHint));

        items.push(
            ui.tabs({
                key: "report-tabs",
                w: "full",
                items: sections.map((name) => ({ id: name, label: name })),
                value: section,
                onChange: v.Handler((event) => {
                    if (disabled || typeof event.value !== "string") return;
                    if (!sections.includes(event.value as Section)) return;
                    section = event.value as Section;
                    changed.Fire();
                }),
            }),
        );

        if (report) {
            const enabledSource = report.enabledSource ?? "builtin";
            const daysSource = report.daysSource ?? "builtin";
            items.push(
                row(
                    "report-export",
                    canExport
                        ? [
                              button("report-export-csv", "Export CSV…", () => exportReport("csv"), !report),
                              button("report-export-json", "Export JSON…", () => exportReport("json"), !report),
                          ]
                        : [hint("Local CSV and JSON export is not available in this host.")],
                ),
                ui.frame({ key: "report-body", w: "full", pad: 10, radius: 8, fill: "surface-1", gap: 6 }, [
                    ui.text(reportText(report, section), { mono: true, wrap: true, selectable: true }),
                ]),
                hint(
                    `Collection: ${report.enabled ? "On" : "Off"} · Source: ${sourceLabel(enabledSource)} · Retention: ${report.days} days · Source: ${sourceLabel(daysSource)}`,
                ),
            );

            items.push(
                ui.settingsList({ key: "report-collection", title: "Project collection", w: "full" }, [
                    ui.settingsRow(
                        {
                            id: "fallback-report-tracking",
                            title: "Collect usage and fallback events",
                            description: `${report.enabled ? "On" : "Off"} for this project · Source: ${sourceLabel(enabledSource)}. ${report.enabled ? "Usage and fallback events stay on this server." : "Turn it on to record future events."}`,
                        },
                        ui.row({ key: "report-tracking-row", gap: 6, align: "center", wrap: true }, [
                            ui.switch({
                                key: "report-collection-toggle",
                                checked: report.enabled,
                                disabled: reportDisabled,
                                label: "Collect project events",
                                onChange: v.Handler((event) => {
                                    if (reportDisabled) return;
                                    return mutate({ enabled: event.checked === true });
                                }),
                            }),
                            button(
                                "report-reset-enabled",
                                "Reset enabled",
                                () => mutate({ resetOverrides: ["enabled"] }, "Collection override reset"),
                                reportDisabled || enabledSource !== "override",
                            ),
                        ]),
                    ),
                    ui.settingsRow(
                        {
                            id: "fallback-report-retention",
                            title: "Retention days",
                            description: `Keep collected events for 1 to 90 days. Effective: ${report.days} days · Source: ${sourceLabel(daysSource)}.`,
                        },
                        ui.row({ key: "report-retention-row", gap: 6, align: "center", wrap: true }, [
                            ui.field({
                                key: "report-retention",
                                editor: retentionEditor,
                                disabled: reportDisabled,
                                w: 80,
                            }),
                            button(
                                "report-retention-save",
                                "Save retention",
                                saveRetention,
                                reportDisabled || !retentionDirty,
                                "primary",
                            ),
                            button(
                                "report-reset-days",
                                "Reset retention",
                                () => mutate({ resetOverrides: ["days"] }, "Retention override reset"),
                                reportDisabled || daysSource !== "override",
                            ),
                        ]),
                    ),
                    ui.settingsRow(
                        {
                            id: "fallback-report-reset-overrides",
                            title: "Reset Reports overrides",
                            description:
                                "Use plugin options or built-in defaults for collection and retention in this project. Stored history is not cleared.",
                        },
                        button(
                            "report-reset-overrides",
                            "Reset all overrides",
                            () => mutate({ resetOverrides: true }, "Reports overrides reset"),
                            reportDisabled || (enabledSource !== "override" && daysSource !== "override"),
                            "danger",
                        ),
                    ),
                    ui.settingsRow(
                        {
                            id: "fallback-report-clear",
                            title: "Clear collected events",
                            description: "Delete stored report events for this project. This cannot be undone.",
                        },
                        button(
                            "report-clear",
                            "Clear…",
                            () => mutate({ clear: true }, "Collected events cleared"),
                            reportDisabled,
                            "danger",
                        ),
                    ),
                ]),
            );
        } else if (context && !customHint && !contextHint && !error) {
            items.push(hint(busy ? "Loading report…" : "No report loaded."));
        }

        return ui.col({ w: "full", gap: 12 }, items);
    }

    function openReports() {
        Layout.OpenSettings(pageId);
        if (!busy) loadReport();
    }

    ctx.AddSettingsPage({
        id: pageId,
        title: "Reports",
        icon: "file",
        description: "Per-session and project usage, fallbacks and collection settings",
        entries: [
            {
                id: "fallback-report-overview",
                title: "Fallback reports",
                description: "Overview, models, agents and fallback history",
                keywords: "reports usage tokens cost models agents fallbacks range today 7d 30d custom export csv json",
            },
            {
                id: "fallback-report-collection",
                title: "Project collection and retention",
                description: "Local collection is on by default. Pause it, change retention or clear history.",
                keywords: "collection opt-out project retention clear disable",
            },
        ],
        render(v) {
            const active = current();
            const key = contextKey(active);
            if (active !== server || key !== lastContext) {
                if (active !== server) {
                    projectKey = "";
                    retentionDirty = false;
                }
                loadReport();
            }
            return v.Memo("reports", `${active}|${key}|${changed.Version()}|${Server.CanWrite()}`, () =>
                page(v, active),
            );
        },
    });

    ctx.AddCommand({ id: "reports", title: "Fallback: Reports", run: openReports });
}
