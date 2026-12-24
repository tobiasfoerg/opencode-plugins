import type { Config, ModelEntry } from "./types.ts";

const MAX_PATTERN_LENGTH = 256;
const STAR = 42;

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

function matchSource(pattern: string, source: string, slash: number): boolean {
    const separator = source.indexOf("/");
    return (
        separator > 0 &&
        separator < source.length - 1 &&
        glob(pattern.slice(0, slash), source.slice(0, separator)) &&
        glob(pattern.slice(slash + 1), source.slice(separator + 1))
    );
}

export function matches(pattern: string, ref: string): boolean {
    if (!validPattern(pattern)) return false;
    const source = baseRef(ref);
    return matchSource(pattern, source, pattern.indexOf("/"));
}

function stricter(
    pattern: string,
    literal: number,
    stars: number,
    best: string,
    bestLiteral: number,
    bestStars: number,
) {
    if (pattern === "*/*") return false;
    if (best === "*/*") return true;
    if (literal !== bestLiteral) return literal > bestLiteral;
    if (stars !== bestStars) return stars < bestStars;
    return pattern < best;
}

export function bestPattern(patterns: Record<string, string[]>, ref: string): string | undefined {
    const source = baseRef(ref);
    const separator = source.indexOf("/");
    if (!(separator > 0 && separator < source.length - 1)) return;
    let best: string | undefined;
    let bestLiteral = 0;
    let bestStars = 0;
    for (const pattern of Object.keys(patterns)) {
        if (!validPattern(pattern)) continue;
        const slash = pattern.indexOf("/");
        if (!matchSource(pattern, source, slash)) continue;
        let stars = 0;
        for (let i = 0; i < pattern.length; i++) if (pattern.charCodeAt(i) === STAR) stars++;
        const literal = pattern.length - stars;
        if (best === undefined || stricter(pattern, literal, stars, best, bestLiteral, bestStars)) {
            best = pattern;
            bestLiteral = literal;
            bestStars = stars;
        }
    }
    return best;
}

const byRef = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function collect(pattern: string, models: readonly ModelEntry[], limit: number): Set<string> | undefined {
    const slash = pattern.indexOf("/");
    const found = new Set<string>();
    for (const model of models) {
        const ref = `${model.providerID}/${model.id}`;
        const source = baseRef(ref);
        if (!matchSource(pattern, source, slash)) continue;
        if (found.has(ref)) continue;
        if (found.size === limit) return;
        found.add(ref);
    }
    return found;
}

export function expand(pattern: string, models: readonly ModelEntry[]): string[] {
    if (!validPattern(pattern)) return [];
    const found = collect(pattern, models, models.length);
    return found ? [...found].sort(byRef) : [];
}

// Stops once a limit is reached so callers can reject oversized expansions
// without materializing every matching model.
export function expandBounded(pattern: string, models: readonly ModelEntry[], limit: number): string[] | undefined {
    if (!validPattern(pattern)) return [];
    const found = collect(pattern, models, limit);
    return found ? [...found].sort(byRef) : undefined;
}

export function patternsOverlap(a: string, b: string, models: readonly ModelEntry[]): boolean {
    if (!validPattern(a) || !validPattern(b)) return false;
    const slashA = a.indexOf("/");
    const slashB = b.indexOf("/");
    for (const model of models) {
        const source = baseRef(`${model.providerID}/${model.id}`);
        if (matchSource(a, source, slashA) && matchSource(b, source, slashB)) return true;
    }
    return false;
}

export const CATCH_ALL = "*/*";

// More-specific base pattern, ignoring the global last-resort catch-all.
export function specificPattern(patterns: Record<string, string[]>, ref: string): string | undefined {
    const best = bestPattern(patterns, ref);
    return best === CATCH_ALL ? undefined : best;
}

export function applicablePattern(config: Config, ref: string): string | undefined {
    if (!config.patterns) return;
    const best = bestPattern(config.patterns, ref);
    if (best === CATCH_ALL && Object.hasOwn(config.providers, ref.split("/", 1)[0])) return;
    return best;
}
