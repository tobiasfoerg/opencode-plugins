import type { Config, ModelEntry } from "../types.ts";

const MAX_PATTERN_LENGTH = 256;

export function validPattern(pattern: string): boolean {
    if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH || pattern.includes("#")) return false;
    const slash = pattern.indexOf("/");
    if (slash < 1 || slash === pattern.length - 1) return false;
    return !/[?[\]{}\\\s\x00-\x1f\x7f]/u.test(pattern) && !pattern.includes("**");
}

function glob(pattern: string, value: string): boolean {
    let p = 0;
    let v = 0;
    let star = -1;
    let retry = 0;
    while (v < value.length) {
        if (p < pattern.length && (pattern[p] === value[v] || pattern[p] === "*")) {
            if (pattern[p] === "*") {
                star = p++;
                retry = v;
            } else {
                p++;
                v++;
            }
        } else if (star !== -1) {
            p = star + 1;
            v = ++retry;
        } else {
            return false;
        }
    }
    while (pattern[p] === "*") p++;
    return p === pattern.length;
}

function baseRef(ref: string): string {
    return ref.split("#", 1)[0];
}

export function matches(pattern: string, ref: string): boolean {
    if (!validPattern(pattern)) return false;
    const source = baseRef(ref);
    const slash = pattern.indexOf("/");
    const separator = source.indexOf("/");
    return (
        separator > 0 &&
        separator < source.length - 1 &&
        glob(pattern.slice(0, slash), source.slice(0, separator)) &&
        glob(pattern.slice(slash + 1), source.slice(separator + 1))
    );
}

export function bestPattern(patterns: Record<string, string[]>, ref: string): string | undefined {
    const found = Object.keys(patterns).filter((pattern) => matches(pattern, ref));
    found.sort((a, b) => {
        if (a === b) return 0;
        if (a === "*/*") return 1;
        if (b === "*/*") return -1;
        const literalDifference = b.length - b.split("*").length + 1 - (a.length - a.split("*").length + 1);
        if (literalDifference) return literalDifference;
        const starDifference = a.split("*").length - b.split("*").length;
        return starDifference || (a < b ? -1 : 1);
    });
    return found[0];
}

export function expand(pattern: string, models: ModelEntry[]): string[] {
    if (!validPattern(pattern)) return [];
    return [
        ...new Set(models.map((model) => `${model.providerID}/${model.id}`).filter((ref) => matches(pattern, ref))),
    ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function applicablePattern(config: Config, ref: string): string | undefined {
    if (!config.patterns) return;
    const best = bestPattern(config.patterns, ref);
    if (best === "*/*" && Object.hasOwn(config.providers, ref.split("/", 1)[0])) return;
    return best;
}
