/**
 * The .npmrc block that routes the project to npm.tolokoban.org:
 *
 *   registry=https://npm.tolokoban.org/
 *   @types:registry=https://registry.npmjs.org/
 *   …one line per scope used by the project…
 *
 * npm asks for the scoped packages as "@scope%2fname", which the web server
 * of npm.tolokoban.org refuses: each scope must come straight from npmjs.org.
 * The other lines of the .npmrc (tokens…) are kept.
 *
 * The scopes are looked for in the whole dependency tree: an unscoped
 * dependency can depend on a scoped package, which npm would ask
 * npm.tolokoban.org for.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { OLD_SCOPE, REGISTRY, type PackageFile, dependencyNames } from "./package.js"
import { NPMJS, type TreeResult } from "./tree.js"

/** Always routed to npmjs.org, even if not used yet: almost every project ends up needing it. */
const BASE_SCOPES = ["@types"]
const MARK_START = "# --- npm.tolokoban.org (written by `npx tolokoban.npm`) ---"
const MARK_END = "# --- end of npm.tolokoban.org ---"
/** Our block, including the ones written by older tools ("written by tools/npm/scripts/migrate.mjs"). */
const BLOCK_RE = /^# --- npm\.tolokoban\.org \(written by [^\n]*\) ---\r?\n[\s\S]*?^# --- end of npm\.tolokoban\.org ---[^\n]*(\r?\n)?/m

const readIfExists = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "")

const SCOPE_RE = /^(@[a-z0-9][\w.~-]*)\//i

export interface NpmrcResult {
    file: string
    /** Null if the file does not change. */
    content: string | null
    created: boolean
    /** Scopes routed to npmjs.org by our block. */
    scopes: string[]
    /** Scopes that the .npmrc already sends to another registry: left as they are. */
    otherScopes: string[]
}

const scopeOf = (name: string) => name.match(SCOPE_RE)?.[1]?.toLowerCase()

/** The scopes that the .npmrc in `dir` sends to another registry than npmjs.org or npm.tolokoban.org. */
export function foreignScopes(dir: string): Set<string> {
    const scopes = new Set<string>()
    const old = readIfExists(join(dir, ".npmrc")).replace(BLOCK_RE, "")
    for (const match of old.matchAll(/^\s*(@[^:\s]+):registry\s*=\s*(\S+)/gm)) {
        const url = match[2] ?? ""
        if (match[1] && !url.includes("npm.tolokoban.org") && !url.includes("registry.npmjs.org")) {
            scopes.add(match[1].toLowerCase())
        }
    }
    return scopes
}

/** The packages of these scopes are not walked: they don't come from npmjs.org. */
export function isWalked(name: string, foreign: Set<string>): boolean {
    if (name.startsWith(OLD_SCOPE)) return false
    const scope = scopeOf(name)
    return !scope || !foreign.has(scope)
}

/** Scopes ("@babel"…) used by the project in `dir`, including the indirect dependencies. */
function projectScopes(pkg: PackageFile, dir: string, previousBlock: string, tree: TreeResult): Set<string> {
    const scopes = new Set(BASE_SCOPES)
    const add = (name: string) => {
        const scope = scopeOf(name)
        if (scope) scopes.add(scope)
    }
    dependencyNames(pkg).forEach(add)
    tree.names.forEach(add)
    const lockText = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock"]
        .map((name) => readIfExists(join(dir, name)))
        .join("\n")
    for (const match of lockText.matchAll(/(?<![\w.-])(@[a-z0-9][\w.~-]*)\/[a-z0-9][\w.~-]*/gi)) add(match[0])
    try {
        for (const entry of readdirSync(join(dir, "node_modules"))) {
            if (entry.startsWith("@") && entry !== "@") add(`${entry}/x`)
        }
    } catch {
        // No node_modules.
    }
    // Scopes added by hand to our previous block.
    for (const match of previousBlock.matchAll(/^\s*(@[^:\s]+):registry\s*=\s*(\S+)/gm)) {
        if (match[2] && !match[2].includes("npm.tolokoban.org")) add(`${match[1]}/x`)
    }
    // The tolokoban.* packages are never scoped.
    scopes.delete("@tolokoban")
    return scopes
}

/** The new content of the .npmrc next to `pkg`; `tree` is its dependency tree. */
export function migrateNpmrc(pkg: PackageFile, dir: string, tree: TreeResult): NpmrcResult {
    const file = join(dir, ".npmrc")
    const created = !existsSync(file)
    const old = readIfExists(file)
    const eol = old.includes("\r\n") ? "\r\n" : "\n"
    const previousBlock = old.match(BLOCK_RE)?.[0] ?? ""
    const scopes = projectScopes(pkg, dir, previousBlock, tree)
    const otherScopes: string[] = []

    const lines = old
        .replace(BLOCK_RE, "")
        .split(/\r?\n/)
        .filter((line) => {
            const key = line.split("=")[0]?.trim() ?? ""
            if (key === "registry") return false // Replaced by ours.
            const scope = key.match(/^(@[^:]+):registry$/)?.[1]?.toLowerCase()
            if (!scope) return true
            // "@scope%2fname" is refused by npm.tolokoban.org.
            if (line.includes("npm.tolokoban.org")) return false
            if (line.includes("registry.npmjs.org")) return !scopes.has(scope) // Ours now.
            // A scope sent to another registry (a private one?) stays there.
            otherScopes.push(scope)
            scopes.delete(scope)
            return true
        })
    while (lines.at(-1)?.trim() === "") lines.pop()

    const sorted = [...scopes].sort()
    const block = [
        MARK_START,
        "# npm.tolokoban.org serves the tolokoban.* packages and redirects the other",
        "# unscoped ones to npmjs.org. Its web server refuses the scoped names",
        '# ("@scope%2fname"), so each scope used here comes straight from npmjs.org.',
        "# Installing a package of a new scope? Add its line here, or you get a 404.",
        `registry=${REGISTRY}`,
        ...sorted.map((scope) => `${scope}:registry=${NPMJS}`),
        MARK_END,
    ]
    const content = [...lines, ...(lines.length > 0 ? [""] : []), ...block, ""].join(eol)
    return { file, content: content === old ? null : content, created, scopes: sorted, otherScopes: otherScopes.sort() }
}
