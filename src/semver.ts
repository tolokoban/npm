/**
 * The part of semver that npm uses to pick the version of a dependency:
 * "1.2.3", "^1.2.3", "~1.2", "1.x", ">=1 <3", "1.2 - 2", "a || b"…
 * (The CLI has no dependency, so no "semver" package.)
 */
type Identifier = string | number

export interface Version {
    major: number
    minor: number
    patch: number
    pre: Identifier[]
}

type Op = "<" | "<=" | ">" | ">=" | "="

interface Comparator {
    op: Op
    v: Version
}

/** Sets of comparators joined by "||"; an empty set matches everything. */
export type Range = Comparator[][]

/** A partial version ("1", "1.2", "1.x", "*"): undefined means "any". */
interface Partial {
    major?: number
    minor?: number
    patch?: number
    pre: Identifier[]
}

const FULL_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i
const PARTIAL_RE = /^v?(\d+|[x*])(?:\.(\d+|[x*]))?(?:\.(\d+|[x*]))?(?:-([0-9a-z.-]+))?(?:\+[0-9a-z.-]+)?$/i
const OP_RE = /^(<=|>=|<|>|=|~>|~|\^)?(.*)$/

const parsePre = (pre: string | undefined): Identifier[] =>
    pre ? pre.split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : []

const version = (major: number, minor: number, patch: number, pre: Identifier[] = []): Version => ({
    major,
    minor,
    patch,
    pre,
})

export function parseVersion(text: string): Version | null {
    const match = text.trim().match(FULL_RE)
    if (!match) return null
    return version(Number(match[1]), Number(match[2]), Number(match[3]), parsePre(match[4]))
}

export function compare(a: Version, b: Version): number {
    if (a.major !== b.major) return a.major - b.major
    if (a.minor !== b.minor) return a.minor - b.minor
    if (a.patch !== b.patch) return a.patch - b.patch
    // A pre-release is lower than the release.
    if (a.pre.length === 0 || b.pre.length === 0) return b.pre.length - a.pre.length
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
        const x = a.pre[i]
        const y = b.pre[i]
        if (x === undefined) return -1
        if (y === undefined) return 1
        if (x === y) continue
        if (typeof x === "number" && typeof y === "number") return x - y
        if (typeof x === "number") return -1
        if (typeof y === "number") return 1
        return x < y ? -1 : 1
    }
    return 0
}

function parsePartial(text: string): Partial | null {
    if (text === "") return { pre: [] }
    const match = text.match(PARTIAL_RE)
    if (!match) return null
    const num = (part: string | undefined) => (part === undefined || /^[x*]$/i.test(part) ? undefined : Number(part))
    const major = num(match[1])
    const minor = major === undefined ? undefined : num(match[2])
    const patch = minor === undefined ? undefined : num(match[3])
    return { major, minor, patch, pre: patch === undefined ? [] : parsePre(match[4]) }
}

/** Matches nothing. */
const NONE: Comparator[] = [{ op: "<", v: version(0, 0, 0, [0]) }]

/** The partial version with its missing parts set to 0. */
const lowerOf = (x: Partial) => version(x.major ?? 0, x.minor ?? 0, x.patch ?? 0, x.pre)

/** The first version after the partial one ("1" → 2.0.0-0, "1.2" → 1.3.0-0). */
const upperOf = (x: Partial & { major: number }) =>
    x.minor === undefined ? version(x.major + 1, 0, 0, [0]) : version(x.major, x.minor + 1, 0, [0])

function caretUpper(x: Partial & { major: number }): Version {
    if (x.major > 0 || x.minor === undefined) return version(x.major + 1, 0, 0, [0])
    if (x.minor > 0 || x.patch === undefined) return version(0, x.minor + 1, 0, [0])
    return version(0, 0, x.patch + 1, [0])
}

function toComparators(op: string, x: Partial): Comparator[] {
    const { major } = x
    if (major === undefined) return op === "<" || op === ">" ? NONE : []
    const xx = { ...x, major }
    const full = x.patch !== undefined
    const low = lowerOf(x)
    switch (op) {
        case "":
        case "=":
            return full ? [{ op: "=", v: low }] : [{ op: ">=", v: low }, { op: "<", v: upperOf(xx) }]
        case ">":
            return full ? [{ op: ">", v: low }] : [{ op: ">=", v: { ...upperOf(xx), pre: [] } }]
        case ">=":
            return [{ op: ">=", v: low }]
        case "<":
            return [{ op: "<", v: full ? low : version(major, x.minor ?? 0, 0, [0]) }]
        case "<=":
            return full ? [{ op: "<=", v: low }] : [{ op: "<", v: upperOf(xx) }]
        case "~":
        case "~>":
            return [{ op: ">=", v: low }, { op: "<", v: upperOf(xx) }]
        case "^":
            return [{ op: ">=", v: low }, { op: "<", v: caretUpper(xx) }]
        default:
            return NONE
    }
}

/** Null if `text` is not a range (a dist-tag like "latest", for instance). */
export function parseRange(text: string): Range | null {
    const range: Range = []
    for (const part of text.split("||")) {
        const set = part.trim()
        const comparators: Comparator[] = []
        const hyphen = set.match(/^(\S+)\s+-\s+(\S+)$/)
        if (hyphen) {
            const from = parsePartial(hyphen[1] ?? "")
            const to = parsePartial(hyphen[2] ?? "")
            if (!from || !to) return null
            if (from.major !== undefined) comparators.push({ op: ">=", v: lowerOf(from) })
            if (to.major !== undefined) {
                comparators.push(
                    to.patch !== undefined
                        ? { op: "<=", v: lowerOf(to) }
                        : { op: "<", v: upperOf({ ...to, major: to.major }) }
                )
            }
        } else {
            const tokens = set
                .replace(/(<=|>=|<|>|=|~>|~|\^)\s+/g, "$1")
                .split(/\s+/)
                .filter(Boolean)
            for (const token of tokens) {
                const [, op = "", rest = ""] = token.match(OP_RE) ?? []
                const partial = parsePartial(rest)
                if (!partial) return null
                comparators.push(...toComparators(op, partial))
            }
        }
        range.push(comparators)
    }
    return range
}

function test({ op, v }: Comparator, ver: Version): boolean {
    const c = compare(ver, v)
    switch (op) {
        case "<":
            return c < 0
        case "<=":
            return c <= 0
        case ">":
            return c > 0
        case ">=":
            return c >= 0
        case "=":
            return c === 0
    }
}

function testSet(set: Comparator[], ver: Version): boolean {
    if (!set.every((comparator) => test(comparator, ver))) return false
    if (ver.pre.length === 0) return true
    // A pre-release only matches a range that names a pre-release of the same version.
    return set.some(
        ({ v }) => v.pre.length > 0 && v.major === ver.major && v.minor === ver.minor && v.patch === ver.patch
    )
}

export function satisfies(text: string, range: Range): boolean {
    const ver = parseVersion(text)
    return ver !== null && range.some((set) => testSet(set, ver))
}

/** The highest of `versions` in `range`, or null. */
export function maxSatisfying(versions: string[], range: Range): string | null {
    let best: { text: string; ver: Version } | null = null
    for (const text of versions) {
        const ver = parseVersion(text)
        if (!ver || !range.some((set) => testSet(set, ver))) continue
        if (!best || compare(ver, best.ver) > 0) best = { text, ver }
    }
    return best?.text ?? null
}
