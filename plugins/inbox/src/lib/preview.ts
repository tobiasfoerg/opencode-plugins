/**
 * Deterministic, privacy-safe title/preview for a visible assistant reply.
 *
 * Extraction only transforms text that the capture layer already observed as a
 * visible `session.text.ended` response. It never reads reasoning, tool output
 * or error payloads, and it never infers content beyond that text.
 */

/** Long replies truncate to a whitespace word boundary inside this range. */
export const PREVIEW_MIN_LENGTH = 60;
/** Hard upper bound including the trailing ellipsis, in Unicode code points. */
export const PREVIEW_MAX_LENGTH = 90;

const ELLIPSIS = "…";
const PLACEHOLDER = "[redacted]";
const LINK_PLACEHOLDER = "[link]";

const SECRET_KEY =
    "(?:" +
    [
        "password",
        "passwd",
        "pwd",
        "passphrase",
        "secret",
        "client[_-]?secret",
        "api[_-]?key",
        "apikey",
        "access[_-]?key",
        "private[_-]?key",
        "auth[_-]?token",
        "access[_-]?token",
        "refresh[_-]?token",
        "id[_-]?token",
        "bearer[_-]?token",
        "token",
        "authorization",
        "auth",
        "credential",
        "credentials",
        "cookie",
        "set-cookie",
        "session[_-]?id",
        "sessionid",
    ].join("|") +
    ")";

// Punctuation may belong to the secret. Stop at a new assignment, including
// one immediately after a comma, so its quoted value is filtered separately.
// Environment/config names commonly prefix a sensitive key (for example
// DB_PASSWORD or SERVICE_API_KEY). Match identifier-like prefixes, but only
// when the complete name ends in a known sensitive key.
const ASSIGNMENT = `["']?\\b(?:[A-Za-z0-9]+[_-])*${SECRET_KEY}\\b["']?\\s*[:=]`;
// The bounded input can end inside a quoted value, even just after a backslash.
const QUOTED_VALUE = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)`;
const KEY_VALUE = new RegExp(`${ASSIGNMENT}\\s*(?:${QUOTED_VALUE}|\\S+?(?=\\s|$|${ASSIGNMENT}))`, "gi");

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
    // BEGIN ... PRIVATE KEY (including PGP block) blocks (including an unterminated block).
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
    // JWTs.
    /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g,
    // Common provider token prefixes.
    /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}/g,
    /\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9_-]{8,}/g,
    /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    /\bAIza[0-9A-Za-z_-]{20,}/g,
    /\bya29\.[0-9A-Za-z_-]{10,}/g,
    /\bglpat-[0-9A-Za-z_-]{10,}/g,
    /\bnpm_[A-Za-z0-9]{16,}/g,
    /\bpypi-[A-Za-z0-9_-]{16,}/g,
    /\bAGE-SECRET-KEY-[A-Z0-9]+/g,
    // Long opaque credential-like tokens: hex strings and mixed alphanumerics.
    /\b(?=[A-Fa-f0-9]{32,}\b)(?=[A-Fa-f0-9]*\d)[A-Fa-f0-9]{32,}\b/g,
    /\b(?=[A-Za-z0-9+/_-]{32,}={0,2}\b)(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}\b/g,
];

function isUnsafeCode(code: number, allowWhitespace: boolean): boolean {
    if (code === 9 || code === 10 || code === 13) return !allowWhitespace;
    if (code <= 31 || (code >= 0x7f && code <= 0x9f)) return true;
    return (
        (code >= 0x200b && code <= 0x200f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2060 && code <= 0x206f) ||
        code === 0xfeff
    );
}

function stripEscapesAndControls(input: string): string {
    const ESC = 27;
    const BEL = 7;
    let result = "";
    for (let index = 0; index < input.length; index++) {
        const code = input.charCodeAt(index);
        if (code === ESC) {
            const next = input.charCodeAt(index + 1);
            if (next === 93) {
                // OSC sequence until BEL or ST (ESC backslash), or end of input.
                let cursor = index + 2;
                while (cursor < input.length) {
                    const current = input.charCodeAt(cursor);
                    if (current === BEL) {
                        cursor += 1;
                        break;
                    }
                    if (current === ESC && input.charCodeAt(cursor + 1) === 92) {
                        cursor += 2;
                        break;
                    }
                    cursor += 1;
                }
                index = cursor - 1;
                result += " ";
                continue;
            }
            if (next === 91) {
                // CSI sequence until its final byte.
                let cursor = index + 2;
                while (cursor < input.length) {
                    const current = input.charCodeAt(cursor);
                    if (current >= 0x40 && current <= 0x7e) {
                        cursor += 1;
                        break;
                    }
                    cursor += 1;
                }
                index = cursor - 1;
                result += " ";
                continue;
            }
            result += " ";
            continue;
        }
        if (isUnsafeCode(code, true)) {
            if (code >= 0x200b) continue;
            result += " ";
            continue;
        }
        result += input[index];
    }
    return result;
}

function hasUnsafePreviewCode(value: string): boolean {
    for (let index = 0; index < value.length; index++) {
        if (isUnsafeCode(value.charCodeAt(index), false)) return true;
    }
    return false;
}

function stripSensitivePayloads(input: string): string {
    let value = stripEscapesAndControls(input.replace(/\r\n?/g, "\n").replace(/\u2028|\u2029/g, "\n"));

    // Hidden HTML comments, including an unterminated comment.
    value = value.replace(/<!--[\s\S]*?(?:-->|$)/g, " ");
    // Script and style bodies are not visible prose.
    value = value.replace(/<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ");
    return value;
}

function withoutFencedCode(input: string): string {
    const kept: string[] = [];
    let fence: { char: string; length: number } | undefined;
    let indented = false;
    let blockStart = true;
    const unquote = (line: string): string => {
        let rest = line;
        for (let depth = 0; depth < 16; depth++) {
            const next = rest.replace(/^ {0,3}> ?/, "");
            if (next === rest) break;
            rest = next;
        }
        return rest;
    };
    for (const raw of input.split("\n")) {
        const line = unquote(raw);
        if (fence) {
            const close = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
            if (close && close[1][0] === fence.char && close[1].length >= fence.length) {
                fence = undefined;
                blockStart = true;
            }
            continue;
        }
        const open = line.match(/^\s{0,3}(`{3,}|~{3,})/);
        if (open) {
            fence = { char: open[1][0], length: open[1].length };
            indented = false;
            blockStart = true;
            continue;
        }
        if (indented) {
            if (line.trim().length === 0 || /^(?: {4}|\t)/.test(line)) continue;
            indented = false;
        }
        if (line.trim().length === 0) {
            kept.push(raw);
            blockStart = true;
            continue;
        }
        if (blockStart && /^(?: {4}|\t)/.test(line)) {
            indented = true;
            continue;
        }
        kept.push(raw);
        blockStart = false;
    }
    return kept.join("\n");
}

function inlineMarkdown(line: string): string {
    return line
        .replace(/!\[[^\]]*\]\((?:[^()]|\([^)]*\))*\)/g, " ")
        .replace(/!\[[^\]]*\]\[[^\]]*\]/g, " ")
        .replace(/\[([^\]]*)\]\((?:[^()]|\([^)]*\))*\)/g, "$1")
        .replace(/\[([^\]]*)\]\[[^\]]*\]/g, "$1")
        .replace(/<((?:https?|mailto):[^>\s]+)>/gi, ` ${LINK_PLACEHOLDER} `)
        .replace(/<\/?[A-Za-z][^>]*>/g, " ")
        .replace(/~~([^~]+)~~/g, "$1")
        .replace(/\*\*\*([^*]+)\*\*\*/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .replace(/\*([^*\n]+)\*/g, "$1")
        .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1")
        .replace(/`+/g, "")
        .replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
}

function markdownToPlain(input: string): string {
    const lines: string[] = [];
    for (const raw of input.split("\n")) {
        if (/^\s{0,3}\[[^\]]+\]:\s*\S+/.test(raw)) continue;
        if (/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(raw)) continue;
        if (/^\s{0,3}(?:[-*_]\s*){3,}$/.test(raw)) continue;
        let line = raw.replace(/^\s{0,3}#{1,6}\s+/, "").replace(/^\s{0,3}(?:>\s?)+/, "");
        line = line.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, "");
        // Keep pipes until after redaction: they may be part of a credential.
        lines.push(inlineMarkdown(line));
    }
    return lines.join(" ");
}

function redactCredentials(input: string): string {
    let value = input;
    // Any URL may carry credentials, query tokens or private paths.
    value = value.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi, ` ${LINK_PLACEHOLDER} `);
    // Authorization schemes first, so the header key/value also consumes the placeholder.
    value = value.replace(/\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token|Digest)\s+\S+/gi, ` ${PLACEHOLDER} `);
    value = value.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, ` ${PLACEHOLDER} `);
    value = value.replace(KEY_VALUE, ` ${PLACEHOLDER} `);
    for (const pattern of CREDENTIAL_PATTERNS) value = value.replace(pattern, ` ${PLACEHOLDER} `);
    return value;
}

function normalizeWhitespace(input: string): string {
    return input.replace(/\s+/g, " ").trim();
}

function truncate(text: string): string {
    const chars = Array.from(text);
    if (chars.length <= PREVIEW_MAX_LENGTH) return text;

    const limit = PREVIEW_MAX_LENGTH - Array.from(ELLIPSIS).length;
    const head = chars.slice(0, limit);
    let end = limit;

    // Never split a redaction or link placeholder.
    const open = head.lastIndexOf("[");
    if (open >= 0 && head.indexOf("]", open) === -1) end = open;
    if (end > PREVIEW_MIN_LENGTH) {
        for (let index = end - 1; index >= 0; index--) {
            if (/\s/.test(head[index])) {
                if (index >= PREVIEW_MIN_LENGTH) end = index;
                break;
            }
        }
    }
    while (end > 0 && /\s/.test(head[end - 1])) end--;
    return `${head.slice(0, end).join("")}${ELLIPSIS}`;
}

/** Extract a bounded, single-line plain-text preview from visible reply text. */
export function extractPreview(text: string): string | undefined {
    if (typeof text !== "string") return undefined;
    // Titles are bounded: do not run redaction and markdown parsing over an
    // arbitrarily large reply. If no safe prose appears in this prefix, omit
    // the optional preview and use the generic label.
    const clean = withoutFencedCode(stripSensitivePayloads(text.slice(0, 32768)));
    const plain = markdownToPlain(clean);
    const safe = normalizeWhitespace(redactCredentials(plain).replace(/\|/g, " "));
    if (safe.length === 0) return undefined;
    const preview = truncate(safe);
    return validPreview(preview) ? preview : undefined;
}

/**
 * Defense-in-depth validation for previews entering storage or row projection.
 * Old entries without a preview stay valid and simply omit the field.
 */
export function validPreview(value: unknown): value is string {
    if (typeof value !== "string") return false;
    const length = Array.from(value).length;
    if (length === 0 || length > PREVIEW_MAX_LENGTH) return false;
    if (value !== normalizeWhitespace(value)) return false;
    if (hasUnsafePreviewCode(value)) return false;
    if (new RegExp(KEY_VALUE.source, "i").test(value)) return false;
    for (const pattern of CREDENTIAL_PATTERNS) {
        if (new RegExp(pattern.source, pattern.flags.replace("g", "")).test(value)) return false;
    }
    if (/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/i.test(value)) return false;
    if (/\bAuthorization\s*[:=]\s*(?:Bearer|Basic|Token|Digest)\s+/i.test(value)) return false;
    if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
    return true;
}
