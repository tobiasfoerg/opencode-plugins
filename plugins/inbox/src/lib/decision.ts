import { createHash } from "node:crypto";
import { validPreview } from "./preview.ts";

export type DecisionModel = (input: {
    preview: string;
    age: "weeks" | "months";
    laterReply: boolean;
}) => "archive" | "keep" | "unsure";

// A small nearest-neighbour text classifier. The labelled English examples
// are synthetic, fixed at build time. No provider, agent or executable model
// files: evaluation only compares the supplied words with these examples.
const model = {
    name: "inbox-nearest-v1",
    weeks: 0.9,
    months: 0.85,
    margin: 0.25,
    archive: [
        "all tests passed",
        "all checks passed",
        "build completed successfully",
        "deployment completed successfully",
        "backup completed successfully",
        "changes committed and pushed",
        "changes saved successfully",
        "pull request merged",
        "update completed successfully",
        "issue resolved",
        "all checks passed no further action needed",
        "done no further action needed",
        "tests passed and build succeeded",
        "nothing to update",
        "everything is up to date",
    ],
    keep: [
        "tests failed",
        "some checks failed",
        "build failed",
        "deployment failed",
        "needs review",
        "waiting for approval",
        "action needed",
        "please confirm",
        "changes requested",
        "issue still open",
        "update pending",
        "tests not run",
    ],
};

function words(text: string) {
    return new Set(text.toLowerCase().match(/[a-z]+/g) ?? []);
}

function similarity(tokens: Set<string>, examples: string[]) {
    let best = 0;
    for (const example of examples) {
        const sample = words(example);
        let matches = 0;
        for (const token of tokens) if (sample.has(token)) matches++;
        best = Math.max(best, (2 * matches) / (sample.size + tokens.size));
    }
    return best;
}

const classify: DecisionModel = ({ preview, age, laterReply }) => {
    // Unknown words, truncated excerpts, requests and compound updates can
    // change the meaning of an otherwise familiar completion notice.
    if (!validPreview(preview) || !/^[a-zA-Z ,]+[.!]?$/.test(preview)) return "unsure";
    const text = preview.toLowerCase().replace(/[.!]$/, "");
    const tokens = words(text);
    const keep = similarity(tokens, model.keep);
    if (keep >= model.weeks) return "keep";
    if (!laterReply || (age !== "weeks" && age !== "months")) return "unsure";
    if (/\b(no|action|needed|nothing)\b/.test(text) && !model.archive.includes(text)) return "unsure";
    // Require a single positive example to explain every content word.
    // Combining fragments from different examples is not sufficient.
    const candidates = model.archive.filter((example) => {
        const known = words(example);
        return [...tokens].every((token) => known.has(token));
    });
    const score = similarity(tokens, candidates);
    return score >= model[age] && score - keep >= model.margin ? "archive" : "unsure";
};

// Approval names this exact model and example set. An OpenCode provider ID
// or loopback URL is never sufficient evidence of local execution.
export function approvedModel(approval: unknown): DecisionModel | undefined {
    if (typeof approval !== "string") return;
    const digest = createHash("sha256").update(JSON.stringify(model)).digest("hex");
    if (approval === `${model.name}:${digest}`) return classify;
}
