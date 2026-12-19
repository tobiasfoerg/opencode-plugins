import { readFileSync } from "node:fs";

const subject =
    /^(?:build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(?:\([a-z0-9][a-z0-9._/-]*\))?!?: \S.*$/u;

export function validSubject(value: string) {
    return subject.test(value);
}

if (import.meta.main) {
    const file = process.argv[2];
    const title = file ? readFileSync(file, "utf8").split(/\r?\n/u, 1)[0] : process.env.PR_TITLE;
    if (!title || !validSubject(title)) {
        console.error(
            `Invalid ${file ? "commit subject" : "PR title"}. Use "type(scope): description", e.g. "fix(fallback): preserve manual selections". See README.md for allowed types.`,
        );
        process.exitCode = 1;
    }
}
