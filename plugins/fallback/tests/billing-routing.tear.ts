import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { format, key, parseRef } from "../src/lib/chains.ts";
import { openServer, paths } from "./plugin-host.ts";

const sessionID = "s";
const parentID = "parent";
const chain = paths.general;
const primary = chain[0];
const cooldownMs = 600_000;
const billingErrors = {
    credits: {
        status: 402,
        type: "provider.unknown",
        code: "insufficient_quota",
        message: "raw-secret-credits",
        response: {
            body: JSON.stringify({
                type: "error",
                error: {
                    type: "insufficient_quota",
                    code: "insufficient_quota",
                    message: "raw-secret-credits",
                },
            }),
        },
    },
    account: {
        status: 402,
        type: "provider.unknown",
        code: "billing_account_exhausted",
        message: "raw-secret-account",
        response: {
            body: JSON.stringify({
                error: {
                    type: "billing_account_exhausted",
                    code: "billing_account_exhausted",
                    message: "raw-secret-account",
                },
            }),
        },
    },
} as const;
type BillingKind = keyof typeof billingErrors;
const billingReason = {
    credits: "Insufficient credits",
    account: "Provider account unavailable",
} as const;
const transientError = {
    status: 429,
    type: "provider.rate-limit",
    message: "Rate limit reached raw-secret-transient",
};
const unsafeErrors = {
    bare402: { status: 402 },
    bare401: { status: 401 },
    bare403: { status: 403 },
    auth: { status: 401, type: "provider.auth", message: "raw-secret-auth" },
    filter: { status: 429, type: "provider.content-filter", message: "raw-secret-filter" },
    cancelled: { status: 503, type: "provider.unknown", message: "request cancelled raw-secret" },
    ambiguousCredits: {
        status: 402,
        type: "provider.unknown",
        message: "Insufficient credits: raw-secret-detail",
    },
} as const;
type UnsafeKind = keyof typeof unsafeErrors;

type Action =
    | { op: "prompt" }
    | { op: "failBilling"; error: BillingKind }
    | { op: "failTransient" }
    | { op: "failUnsafe"; error: UnsafeKind }
    | { op: "reset" }
    | { op: "advance" };
type State = {
    billing: string[];
    cooling: Record<string, number>;
    attempted: string[];
    selected: string;
    turn: number;
    notified: Record<string, boolean>;
    sessionNotices: number;
    parentNotices: number;
};
type Notice = { sessionID: string; id?: string; type?: string; resume?: boolean; text: string; description?: string };
type Snapshot = {
    now: number;
    selected: string | null;
    preferred: string | null;
    attempted: string[] | null;
    cooldowns: Record<string, number>;
    messages: Notice[];
    storage: string;
};
type Decision = { retry: false } | { retry: true; delay: number };
type Reply =
    | { kind: "prompt"; blocked: true; error?: string; now: number; added: Notice[] }
    | { kind: "prompt"; blocked: false; model: string; now: number; added: Notice[] }
    | {
          kind: "fail";
          failure: "billing" | "transient";
          error?: BillingKind;
          model: string;
          now: number;
          decision: Decision;
          backupModel: string | null;
          selectedBefore: string | null;
          selectedAfter: string | null;
          cooldownsBefore: string[];
          cooldownsAfter: string[];
          reason?: string;
          added: Notice[];
      }
    | {
          kind: "failUnsafe";
          error: UnsafeKind;
          model: string;
          now: number;
          decision: Decision;
          selectedBefore: string | null;
          selectedAfter: string | null;
          cooldownsAfter: string[];
          added: Notice[];
          statusEqual: boolean;
          storageBefore: string;
          storageAfter: string;
      }
    | {
          kind: "reset";
          selected: string | null;
          lastFailure?: unknown;
          cooldowns: Record<string, number>;
          now: number;
          added: Notice[];
      }
    | { kind: "advance"; now: number; added: Notice[] };

const appHost = host<
    Awaited<ReturnType<typeof openServer>> & {
        data: Map<string, unknown>;
        clockMs: () => number;
        advance: (ms: number) => Promise<void>;
    },
    Action,
    Reply,
    Snapshot
>({
    clock: "virtual",
    async open(ctx) {
        assert(ctx.clock, "virtual clock available");
        const data = new Map<string, unknown>();
        const app = await openServer(data);
        app.sessions[parentID] = { agent: "general" };
        app.sessions[sessionID] = { agent: "general", model: parseRef(primary), parentID };
        return {
            ...app,
            data,
            clockMs: () => ctx.clock!.nowMs(),
            advance: (ms: number) => ctx.clock!.advanceMs(ms),
        };
    },
    close: (app) => app.close?.(),
    async act(app, action) {
        const now = app.clockMs();
        const before = app.messages.length;
        const added = () => app.messages.slice(before) as Notice[];
        if (action.op === "advance") {
            await app.advance(cooldownMs);
            return { kind: "advance", now: app.clockMs(), added: added() };
        }
        if (action.op === "reset") {
            const status = await app.rpc.reset({ sessionID });
            if ("error" in status) throw new Error(status.error);
            return {
                kind: "reset",
                selected: status.selected,
                lastFailure: status.lastFailure,
                cooldowns: status.cooldowns,
                now,
                added: added(),
            };
        }
        if (action.op === "prompt") {
            // Compare the actual named command against the next admission under
            // the same clock, including after recovery, exhaustion and reset.
            const command = app.commands.find((entry) => entry.name === "fallback")!;
            const prior = JSON.stringify([app.sessions, [...app.data]]);
            await command.execute({ sessionID, prompt: { text: "explain" } });
            expectNotices(added(), 1, 0, "explain");
            expect(JSON.stringify([app.sessions, [...app.data]]), "explain-is-read-only").toEqual(prior);
            // Consume only the requested explanation from the test outbox;
            // the existing counters track automatic notices.
            const explanation = app.messages.pop()?.description ?? "";
            const prediction = explanation.match(/^Next prompt: (\S+)/m)?.[1];
            let request;
            try {
                request = await app.prompt(sessionID, "general");
            } catch (error) {
                expect(prediction, "explain-predicts-rejection").toEqual("blocked");
                return {
                    kind: "prompt",
                    blocked: true,
                    error: error instanceof Error ? error.message : String(error),
                    now,
                    added: added(),
                };
            }
            expect(prediction, "explain-predicts-admission").toEqual(request ? format(request.model) : "blocked");
            if (!request) return { kind: "prompt", blocked: true, now, added: added() };
            return { kind: "prompt", blocked: false, model: format(request.model), now, added: added() };
        }
        if (action.op === "failUnsafe") {
            const request = await app.request(sessionID);
            const model = format(request.model);
            const statusBefore = await app.rpc.status({ sessionID });
            const storageBefore = JSON.stringify([...app.data.entries()]);
            const error = unsafeErrors[action.error];
            const event = await app.failEvent(request, { retry: true, delay: 500 }, error);
            const statusAfter = await app.rpc.status({ sessionID });
            await app.emit("session.execution.failed", { sessionID, error });
            return {
                kind: "failUnsafe",
                error: action.error,
                model,
                now,
                decision: event.decision,
                selectedBefore: statusBefore.selected,
                selectedAfter: statusAfter.selected,
                cooldownsAfter: Object.keys(statusAfter.cooldowns).sort(),
                added: added(),
                statusEqual: JSON.stringify(statusBefore) === JSON.stringify(statusAfter),
                storageBefore,
                storageAfter: JSON.stringify([...app.data.entries()]),
            };
        }
        const request = await app.request(sessionID);
        const model = format(request.model);
        const statusBefore = await app.rpc.status({ sessionID });
        const error = action.op === "failBilling" ? billingErrors[action.error] : transientError;
        const event = await app.failEvent(request, { retry: true, delay: 500 }, error);
        let backupModel: string | null = null;
        if (event.decision.retry) {
            // Follow the native retry by actually dispatching the backup through
            // model.request before emitting its verified step outcome.
            const backup = await app.request(sessionID);
            backupModel = format(backup.model);
            const stepID = `m-${action.op}-${now}-${app.messages.length}-${model}`;
            await app.emit("session.step.started", {
                sessionID,
                agent: "general",
                model: backup.model,
                assistantMessageID: stepID,
            });
            await app.emit("session.step.ended", { sessionID, assistantMessageID: stepID, finish: "stop" });
            await app.emit("session.execution.succeeded", { sessionID, id: `exec-${stepID}` });
        } else {
            await app.emit("session.execution.failed", { sessionID, error });
        }
        const statusAfter = await app.rpc.status({ sessionID });
        return {
            kind: "fail",
            failure: action.op === "failBilling" ? "billing" : "transient",
            ...(action.op === "failBilling" ? { error: action.error } : {}),
            model,
            now,
            decision: event.decision,
            backupModel,
            selectedBefore: statusBefore.selected,
            selectedAfter: statusAfter.selected,
            cooldownsBefore: Object.keys(statusBefore.cooldowns).sort(),
            cooldownsAfter: Object.keys(statusAfter.cooldowns).sort(),
            ...(statusAfter.lastFailure ? { reason: statusAfter.lastFailure.reason } : {}),
            added: added(),
        };
    },
    async observe(app) {
        const status = await app.rpc.status({ sessionID });
        return {
            now: app.clockMs(),
            selected: status.selected,
            preferred: status.preferred,
            attempted: status.attempted ?? null,
            cooldowns: status.cooldowns,
            messages: app.messages as Notice[],
            storage: JSON.stringify([...app.data.entries()]),
        };
    },
});

function healthy(state: State, now: number) {
    return chain.filter((entry) => {
        const ref = parseRef(entry);
        if (state.billing.includes(ref.providerID)) return false;
        return !((state.cooling[key(ref)] ?? 0) > now);
    });
}

function activeCooldownKeys(failed: Record<string, number>, now: number) {
    return Object.fromEntries(Object.entries(failed).filter(([, until]) => until > now));
}

function count(notices: Notice[], target: string) {
    return notices.filter((notice) => notice.sessionID === target).length;
}

function expectNotices(notices: Notice[], session: number, parent: number, label: string) {
    expect(count(notices, sessionID), `${label}-session-notices`).toEqual(session);
    expect(count(notices, parentID), `${label}-parent-notices`).toEqual(parent);
    for (const notice of notices) {
        expect(notice.type, `${label}-synthetic`).toEqual("synthetic");
        expect(notice.resume, `${label}-non-waking`).toEqual(false);
        expect(JSON.stringify(notice).includes("raw-secret"), `${label}-sanitized`).toEqual(false);
    }
}

export default test<Action, State, { app: typeof appHost }>({
    id: "fallback-billing-cooldown-routing",
    maxSteps: 12,
    hosts: { app: appHost },
    state: () => ({
        billing: [],
        cooling: {},
        attempted: [],
        selected: primary,
        turn: 0,
        notified: {},
        sessionNotices: 0,
        parentNotices: 0,
    }),
    choices() {
        return [
            choice<Action>({ op: "prompt" }, 3),
            choice<Action>({ op: "failBilling", error: "credits" }, 2),
            choice<Action>({ op: "failBilling", error: "account" }),
            choice<Action>({ op: "failTransient" }, 2),
            choice<Action>({ op: "failUnsafe", error: "bare402" }, 2),
            choice<Action>({ op: "failUnsafe", error: "auth" }),
            choice<Action>({ op: "failUnsafe", error: "filter" }),
            choice<Action>({ op: "failUnsafe", error: "cancelled" }),
            choice<Action>({ op: "failUnsafe", error: "ambiguousCredits" }),
            choice<Action>({ op: "reset" }),
            choice<Action>({ op: "advance" }),
        ];
    },
    act(w, action) {
        w.hosts.app.send(action);
    },
    reply(w, sent, reply) {
        const result = reply as Reply;
        if (result.kind === "advance") {
            expectNotices(result.added, 0, 0, "advance");
            return;
        }
        if (result.kind === "reset") {
            expectNotices(result.added, 0, 0, "reset");
            expect(result.selected, "reset-restores-primary").toEqual(primary);
            expect(result.lastFailure, "reset-clears-last-failure").toEqual(undefined);
            expect(result.cooldowns, "reset-clears-cooldowns").toEqual({});
            w.state.billing = [];
            w.state.cooling = {};
            w.state.attempted = [key(parseRef(primary))];
            w.state.selected = primary;
            return;
        }
        if (result.kind === "prompt") {
            const candidates = healthy(w.state, result.now);
            if (result.blocked) {
                expect(candidates, "prompt-blocked-only-without-healthy-model").toEqual([]);
                expectNotices(result.added, 1, 1, "blocked-prompt");
                const description = result.added.find((notice) => notice.sessionID === sessionID)?.description ?? "";
                assert(
                    description.startsWith("Fallback blocked this request for general: "),
                    "blocked-notice-sanitized",
                    description,
                );
                w.state.sessionNotices++;
                w.state.parentNotices++;
            } else {
                expect(candidates.length > 0, "prompt-success-requires-healthy-model").toEqual(true);
                const expected = candidates[0];
                expect(result.model, "prompt-recovers-first-healthy-model").toEqual(expected);
                expectNotices(result.added, 0, 0, "healthy-prompt");
                w.state.cooling = activeCooldownKeys(w.state.cooling, result.now);
                const skipped = chain
                    .filter((entry) => w.state.billing.includes(parseRef(entry).providerID))
                    .map((entry) => key(parseRef(entry)));
                w.state.attempted = [
                    ...new Set([key(parseRef(expected)), ...Object.keys(w.state.cooling), ...skipped]),
                ];
                w.state.selected = expected;
            }
            w.state.turn++;
            return;
        }
        if (result.kind === "failUnsafe") {
            expect(result.model, "unsafe-requests-current-selection").toEqual(w.state.selected);
            expect(result.decision, "unsafe-veto-decision").toEqual({ retry: false });
            expect(result.selectedBefore, "unsafe-before-selection").toEqual(w.state.selected);
            expect(result.selectedAfter, "unsafe-selection-unchanged").toEqual(w.state.selected);
            expect(result.cooldownsAfter, "unsafe-adds-no-cooldown").toEqual(
                Object.keys(activeCooldownKeys(w.state.cooling, result.now)).sort(),
            );
            expect(result.statusEqual, "unsafe-status-unchanged").toEqual(true);
            expect(result.storageBefore, "unsafe-storage-unchanged").toEqual(result.storageAfter);
            expectNotices(result.added, 0, 0, "unsafe");
            return;
        }
        const action = sent.action as Extract<Action, { op: "failBilling" } | { op: "failTransient" }>;
        const billing = action.op === "failBilling";
        const current = w.state.selected;
        const currentRef = parseRef(current);
        const currentKey = key(currentRef);
        const expectedReason = billing ? billingReason[action.error] : "HTTP 429";
        expect(result.model, "fail-requests-current-selection").toEqual(current);
        expect(result.selectedBefore, "fail-before-selection").toEqual(current);
        expect(result.reason, "fail-reason-fixed").toEqual(expectedReason);

        const expectedBilling = [...w.state.billing];
        if (billing && !expectedBilling.includes(currentRef.providerID)) {
            expectedBilling.push(currentRef.providerID);
        }
        const attempted = new Set([...w.state.attempted, currentKey]);
        const expectedTarget = chain.find((entry) => {
            const ref = parseRef(entry);
            const refKey = key(ref);
            if (w.state.cooling[refKey]) return false;
            if (attempted.has(refKey)) return false;
            return !expectedBilling.includes(ref.providerID);
        });
        const expectedRetry = expectedTarget !== undefined;
        const expectedSelected = expectedTarget ?? current;
        const expectedDecision: Decision = expectedRetry ? { retry: true, delay: 0 } : { retry: false };
        expect(result.decision, "fail-decision-exact").toEqual(expectedDecision);
        expect(result.selectedAfter, "fail-target-order-exact").toEqual(expectedSelected);
        expect(result.backupModel, "fail-dispatched-backup").toEqual(expectedRetry ? expectedSelected : null);

        const expectedCooling = { ...w.state.cooling };
        if (billing) {
            expect(result.cooldownsAfter, "billing-adds-no-cooldown").toEqual(
                Object.keys(activeCooldownKeys(w.state.cooling, result.now)).sort(),
            );
        } else {
            expectedCooling[currentKey] = result.now + cooldownMs;
            expect(result.cooldownsBefore, "transient-before-cooldowns").toEqual(
                Object.keys(activeCooldownKeys(w.state.cooling, result.now)).sort(),
            );
            expect(result.cooldownsAfter, "transient-cooldown-exact").toEqual(
                Object.keys(activeCooldownKeys(expectedCooling, result.now)).sort(),
            );
        }
        if (expectedTarget) attempted.add(key(parseRef(expectedTarget)));
        w.state.billing = expectedBilling;
        w.state.cooling = expectedCooling;
        w.state.attempted = [...attempted];
        w.state.selected = expectedSelected;

        if (expectedRetry) {
            expectNotices(result.added, 1, 0, billing ? "billing-success" : "transient-success");
            const notice = result.added.find((item) => item.sessionID === sessionID);
            assert(
                notice?.description ===
                    `Automatic fallback succeeded for general: ${current} → ${expectedSelected} · ${expectedReason}.`,
                "success-notice-sanitized",
                notice?.description,
            );
            expect(notice?.text, "success-notice-non-waking").toEqual(
                "Automatic fallback succeeded. No action required.",
            );
            w.state.sessionNotices++;
        } else {
            const terminalKey = `${w.state.turn}:${current}:${expectedReason}`;
            const expected = w.state.notified[terminalKey] ? 0 : 1;
            expectNotices(result.added, expected, expected, billing ? "billing-exhausted" : "transient-exhausted");
            if (expected) {
                const description = result.added.find((item) => item.sessionID === sessionID)?.description ?? "";
                assert(
                    description.startsWith(`Fallback exhausted for general: ${expectedReason}`),
                    "exhausted-notice-sanitized",
                    description,
                );
                w.state.notified[terminalKey] = true;
                w.state.sessionNotices++;
                w.state.parentNotices++;
            }
        }
    },
    check(w) {
        const snap = w.snapshots.app;
        expect(JSON.stringify(snap).includes("raw-secret"), "no-provider-secret-in-status-storage-or-notices").toEqual(
            false,
        );
        for (const message of snap.messages) {
            expect(message.type, "status-messages-synthetic").toEqual("synthetic");
            expect(message.resume, "status-messages-non-waking").toEqual(false);
        }
        expect(count(snap.messages, sessionID), "session-notice-total").toEqual(w.state.sessionNotices);
        expect(count(snap.messages, parentID), "parent-notice-total").toEqual(w.state.parentNotices);
        expect(new Set(snap.messages.map((message) => message.id)).size, "notice-ids-unique").toEqual(
            snap.messages.length,
        );
        const active = activeCooldownKeys(w.state.cooling, snap.now);
        expect(snap.cooldowns, "visible-cooldowns-equal-active-transient-failures").toEqual(active);
        if (snap.selected !== null) {
            expect(snap.selected, "selected-matches-model-state").toEqual(w.state.selected);
            expect(snap.preferred, "preferred-origin-preserved").toEqual(snap.selected === primary ? null : primary);
        }
    },
});
