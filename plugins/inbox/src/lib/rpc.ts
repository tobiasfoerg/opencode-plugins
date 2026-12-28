import { Rpc } from "@opencode/plugin/rpc";

const batch = {
    input: {
        type: "object",
        properties: {
            sessionID: { type: "string" },
            filter: {
                type: "string",
                enum: ["review", "unread", "actions", "saved", "archived", "snoozed", "all"],
            },
            op: { type: "string", enum: ["read", "unread"] },
            items: {
                type: "array",
                items: {
                    type: "object",
                    properties: {
                        id: { type: "string" },
                        revision: { type: "integer", minimum: 1 },
                        edit: { type: "integer", minimum: 0 },
                    },
                    required: ["id", "revision", "edit"],
                    additionalProperties: false,
                },
            },
        },
        required: ["sessionID", "filter", "op", "items"],
        additionalProperties: false,
    },
    output: { type: "object" },
} as const;

export default Rpc.define({
    id: "inbox",
    methods: {
        subscription: {
            input: {
                type: "object",
                properties: {
                    sessionID: { type: "string" },
                    revision: { type: "string" },
                    target: { type: "string" },
                    op: { type: "string", enum: ["enable", "disable", "autoOn", "autoOff"] },
                },
                required: ["sessionID", "revision", "op"],
                additionalProperties: false,
            },
            output: { type: "object" },
        },
        preferences: {
            input: {
                type: "object",
                properties: {
                    sessionID: { type: "string" },
                    revision: { type: "string" },
                    key: { type: "string", enum: ["defaultFilter", "snoozeMinutes", "previewReplies", "all"] },
                    value: { anyOf: [{ type: "string" }, { type: "integer" }, { type: "boolean" }] },
                },
                required: ["sessionID", "revision", "key"],
                additionalProperties: false,
            },
            output: { type: "object" },
        },
        change: {
            input: {
                type: "object",
                properties: {
                    sessionID: { type: "string" },
                    id: { type: "string" },
                    revision: { type: "integer", minimum: 1 },
                    edit: { type: "integer", minimum: 0 },
                    op: {
                        type: "string",
                        enum: [
                            "read",
                            "unread",
                            "save",
                            "unsave",
                            "snooze",
                            "unsnooze",
                            "archive",
                            "restore",
                            "resolve",
                            "reopen",
                        ],
                    },
                    until: { type: "integer" },
                },
                required: ["sessionID", "id", "revision", "edit", "op"],
                additionalProperties: false,
            },
            output: { type: "object" },
        },
        bulk: batch,
        undoBulk: batch,
        list: {
            input: {
                type: "object",
                properties: {
                    sessionID: { type: "string" },
                    filter: {
                        type: "string",
                        enum: ["review", "unread", "actions", "saved", "archived", "snoozed", "all"],
                    },
                },
                required: ["sessionID"],
                additionalProperties: false,
            },
            output: { type: "object" },
        },
    },
    events: { changed: { schema: { type: "object", additionalProperties: false } } },
});
