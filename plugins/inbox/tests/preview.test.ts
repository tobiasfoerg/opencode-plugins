import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import { PREVIEW_MAX_LENGTH, PREVIEW_MIN_LENGTH, extractPreview, validPreview } from "../src/lib/preview.ts";

function length(value: string): number {
    return Array.from(value).length;
}

test("short visible text is normalized deterministically and never inferred", () => {
    assert.equal(
        extractPreview("  Deploy\u00a0finished\twith\n\nall checks passing.  "),
        "Deploy finished with all checks passing.",
    );
    assert.equal(
        extractPreview("Deploy finished with all checks passing."),
        extractPreview("Deploy finished with all checks passing."),
    );
    assert.equal(extractPreview(""), undefined);
    assert.equal(extractPreview(" \n\t\r\n "), undefined);
    assert.equal(extractPreview("a\u200Bb\u202Ec\u001b[31md"), "abc d");
    assert.equal(extractPreview(42 as unknown as string), undefined);
});

test("markdown becomes readable single-line plain text without links, images or scripts", () => {
    assert.equal(
        extractPreview(
            "# Release summary\n\n> **Done:** deployed [service](https://example.test/service?token=SECRET_TOKEN) and *verified* ~~old~~ `checks`.",
        ),
        "Release summary Done: deployed service and verified old checks.",
    );
    assert.equal(extractPreview("- [x] First step\n- Second item\n1. Numbered"), "First step Second item Numbered");
    assert.equal(extractPreview("| Name | Value |\n| --- | --- |\n| Alpha | Beta |"), "Name Value Alpha Beta");
    assert.equal(extractPreview("<b>Bold</b> text <https://example.test/private>"), "Bold text [link]");
    assert.equal(extractPreview("![secret alt](https://example.test/image?token=SECRET) Caption"), "Caption");
    assert.equal(
        extractPreview("Read [the guide][guide] now\n\n[guide]: https://example.test/private"),
        "Read the guide now",
    );
    assert.equal(extractPreview("\u001b[31mRed\u001b[0m <script>alert('SECRET')</script> text"), "Red text");
    assert.equal(extractPreview("Visible <!-- hidden SECRET --> text"), "Visible text");
    assert.equal(extractPreview("---\n***\nVisible text"), "Visible text");
});

test("fenced code blocks, unclosed fences and code-only replies never leak a preview", () => {
    assert.equal(
        extractPreview("Before fence.\n```js\nTOOL_SECRET\n```\nBetween.\n~~~py\nPY_SECRET\n~~~\nAfter fence."),
        "Before fence. Between. After fence.",
    );
    assert.equal(extractPreview("Kept text.\n```\nUNCLOSED_SECRET"), "Kept text.");
    assert.equal(extractPreview("```ts\nconst secret = 'NEVER_PREVIEWED';\n```"), undefined);
    assert.equal(extractPreview("~~~\npassword=hunter2\n~~~"), undefined);
    assert.equal(extractPreview("<!-- only hidden comment -->"), undefined);
    assert.equal(extractPreview("<script>only_script()</script>"), undefined);
});

test("indented and quoted code blocks never leak a preview", () => {
    assert.equal(
        extractPreview("Visible summary.\n\n    const PRIVATE_INDENTED = 'secret value';\n\nAfter code."),
        "Visible summary. After code.",
    );
    assert.equal(extractPreview("\tprivate_indented_code_only"), undefined);
    assert.equal(
        extractPreview("Quoted prose.\n\n> ```sh\n> export PRIVATE_QUOTED_CODE=secret\n> ```\n\nDone."),
        "Quoted prose. Done.",
    );
    assert.equal(extractPreview("> > ~~~\n> > SECRET_NESTED_QUOTE\n> > ~~~"), undefined);
});

test("credential-like text is redacted before preview persistence", () => {
    const cases: Array<[string, RegExp]> = [
        ["Rotate sk-proj-abc123456789 now", /sk-proj|abc123456789/],
        ["Use ghp_abcdefghijklmnopqrstuvwxyz1234 for access", /ghp_|abcdefghijklmnopqrstuvwxyz/],
        ["Token xoxb-1234567890-abcdefgh here", /xoxb|abcdefgh/],
        ["AWS key AKIAABCDEFGHIJKLMNOP", /AKIA|ABCDEFGHIJKLMNOP/],
        ["JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123", /eyJhbGci|signature123/],
        ["Set password=hunter2 and continue", /password|hunter2/],
        ["API_KEY=sample|fictional", /API_KEY|sample|fictional/],
        ["**API_KEY**: sample|fictional", /API_KEY|sample|fictional/],
        ["Authorization: Bearer example123\n\n| Result |", /Bearer|example123/],
        ["| Authorization: Basic example123 |", /Basic|example123/],
        ["| **Authorization**: Token sample|fictional |", /Token|sample|fictional/],
        ["DB_PASSWORD=fictional", /DB_PASSWORD|fictional/],
        ["SERVICE_DB_PASSWORD=fictional", /SERVICE_DB_PASSWORD|fictional/],
        ["MY_APP_API_KEY=sample|fictional", /MY_APP_API_KEY|sample|fictional/],
        ['JSON {"api_key":"topsecret","note":"ok"}', /api_key|topsecret/],
        ["Authorization: Bearer abc.def.ghi", /Authorization|Bearer|abc\.def\.ghi/],
        ["Authorization: Token abcdef123", /Authorization|Token|abcdef123/],
        ["Basic dXNlcjpwYXNz", /Basic|dXNlcjpwYXNz/],
        ["postgres://user:supersecret@db.local/app?password=topsecret", /supersecret|topsecret|postgres/],
        ["Open https://user:pass@example.test/private?token=TOPSECRET now", /pass@|TOPSECRET|example\.test/],
        ["Key -----BEGIN PRIVATE KEY----- ABCDEF -----END PRIVATE KEY----- done", /BEGIN PRIVATE KEY|ABCDEF/],
        ["Hash deadbeefdeadbeefdeadbeefdeadbeef1234", /deadbeefdeadbeef/],
        ["Opaque abcdefghijklmnopqrstuvwxyz0123456789", /abcdefghijklmnopqrstuvwxyz/],
        ["See [docs](https://example.test/?token=TOPSECRET) please", /TOPSECRET|example\.test/],
    ];
    for (const [input, secret] of cases) {
        const preview = extractPreview(input);
        assert.notEqual(preview, undefined, input);
        assert.equal(secret.test(preview!), false, `${input} => ${preview}`);
        assert.equal(validPreview(preview), true, `${input} => ${preview}`);
    }

    // Normal prose mentioning token budgets is not falsely treated as a credential.
    assert.equal(extractPreview("Token budget is 100 and growing"), "Token budget is 100 and growing");
    // Placeholder text itself stays safe and readable.
    assert.equal(extractPreview("Rotate sk-proj-abc123456789 now"), "Rotate [redacted] now");
    assert.equal(extractPreview("Open https://example.test/private now"), "Open [link] now");
    assert.equal(extractPreview("See [docs](https://example.test/?token=TOPSECRET) please"), "See docs please");
    assert.equal(extractPreview("Set password=hunter2 and continue"), "Set [redacted] and continue");
});

test("long replies truncate deterministically in the 60-90 character target range", () => {
    const text =
        "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty";
    const first = extractPreview(text);
    assert.equal(typeof first, "string");
    assert.equal(first, extractPreview(text));
    const size = length(first!);
    assert.ok(size >= PREVIEW_MIN_LENGTH && size <= PREVIEW_MAX_LENGTH, `length ${size}`);
    assert.equal(first!.endsWith("…"), true);
    // Ends on a word boundary and drops the remaining tail.
    assert.equal(first, "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen…");
    assert.equal(first!.includes("sixteen"), false);

    const unbroken = extractPreview("x".repeat(200));
    assert.notEqual(unbroken, undefined);
    assert.equal(length(unbroken!), PREVIEW_MAX_LENGTH);
    assert.equal(unbroken, `${"x".repeat(PREVIEW_MAX_LENGTH - 1)}…`);

    const emoji = extractPreview("😀".repeat(120));
    assert.notEqual(emoji, undefined);
    assert.equal(length(emoji!), PREVIEW_MAX_LENGTH);
    assert.equal(emoji!.endsWith("…"), true);
    assert.equal(emoji!.includes("\uFFFD"), false);
});

test("truncation does not split redaction placeholders or reveal a partial secret", () => {
    const input = `${"word ".repeat(17)}sk-proj-abc123456789 tail`;
    const preview = extractPreview(input);
    assert.notEqual(preview, undefined);
    const size = length(preview!);
    assert.ok(size >= PREVIEW_MIN_LENGTH && size <= PREVIEW_MAX_LENGTH, `length ${size}`);
    assert.equal(preview!.endsWith("…"), true);
    assert.equal(preview!.includes("sk-proj"), false);
    assert.equal(preview!.includes("abc123456789"), false);
    assert.equal(preview!.includes("[redac"), false);
    assert.equal(validPreview(preview), true);

    // A placeholder fully inside the boundary remains intact.
    const early = extractPreview(
        `Rotate sk-proj-abc123456789 ${"then verify every deployment step carefully ".repeat(4)}`,
    );
    assert.notEqual(early, undefined);
    assert.equal(early!.startsWith("Rotate [redacted] then verify"), true);
    assert.equal(early!.includes("[redac…"), false);
    assert.equal(validPreview(early), true);
});

test("a quoted credential cut off at an escape never exposes the remaining words", () => {
    for (const quote of ['"', "'"]) {
        assert.equal(extractPreview(`Set token=${quote}alpha bravo charlie\\`), "Set [redacted]");
        assert.equal(extractPreview(`Set token=${quote}alpha\\${quote} bravo${quote} done`), "Set [redacted] done");
    }
});

test("unquoted credential values are redacted through punctuation and PGP blocks are removed", () => {
    for (const pair of [
        "password=alpha,token= bravo",
        'password=alpha,token="bravo charlie"',
        'password=alpha;"token":"bravo charlie',
    ]) {
        assert.equal(extractPreview(pair), "[redacted] [redacted]");
    }
    assert.equal(extractPreview("Set password=ab)cd,ef;gh and continue"), "Set [redacted] and continue");
    assert.equal(extractPreview('Set password="ab)cd,ef;gh" and continue'), "Set [redacted] and continue");
    assert.equal(
        extractPreview(
            "Key -----BEGIN PGP PRIVATE KEY BLOCK-----\nSECRET_PGP_BODY\n-----END PGP PRIVATE KEY BLOCK----- done",
        ),
        "Key [redacted] done",
    );
    assert.equal(extractPreview("-----BEGIN PGP PRIVATE KEY BLOCK-----\nUNTERMINATED_PGP_SECRET"), "[redacted]");
});

test("validPreview rejects unsafe stored values while accepting extracted previews", () => {
    const generated = extractPreview("Deployment finished with all checks passing and no remaining blockers.");
    assert.equal(validPreview(generated), true);
    assert.equal(validPreview("Short plain preview"), true);
    assert.equal(validPreview("[redacted] [link]"), true);

    const rejected: unknown[] = [
        "",
        " ",
        " leading",
        "trailing ",
        "double  space",
        "line\nbreak",
        "tab\there",
        "control\u0007bell",
        "bidi \u202E override",
        "x".repeat(PREVIEW_MAX_LENGTH + 1),
        "Password: hunter2",
        "DB_PASSWORD=fictional",
        "SERVICE_DB_PASSWORD=fictional",
        "api_key=sk-live-1234567890abcdef",
        "Bearer abcdef123456",
        "https://example.test/path",
        "postgres://db.local/app",
        123,
        null,
        undefined,
    ];
    for (const value of rejected) {
        assert.equal(validPreview(value), false, String(value));
    }
});
