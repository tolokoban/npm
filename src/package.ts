/**
 * Move a package.json from "@tolokoban/*" to "tolokoban.*".
 */
import { readFileSync } from "node:fs"

export const REGISTRY = "https://npm.tolokoban.org/"
export const OLD_SCOPE = "@tolokoban/"
export const NEW_PREFIX = "tolokoban."
export const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const

type Json = Record<string, unknown>

export interface PackageFile {
    file: string
    json: Json
    indent: string
    eol: string
    finalEol: boolean
}

export interface Change {
    /** "name", "dependencies.@tolokoban/ui"... */
    where: string
    before: string
    after: string
}

export interface MigrationResult {
    changes: Change[]
    /** Dependencies on "@tolokoban/*" that are not resolved by a registry, left as they are. */
    kept: Change[]
    /** Names of the "tolokoban.*" packages this package now depends on. */
    dependsOn: string[]
}

export function readPackage(file: string): PackageFile {
    const text = readFileSync(file, "utf8")
    const json: unknown = JSON.parse(text)
    if (typeof json !== "object" || json === null || Array.isArray(json)) {
        throw new Error(`${file} does not contain a JSON object.`)
    }
    return {
        file,
        json: json as Json,
        indent: text.match(/^[{[]\r?\n([ \t]+)/)?.[1] ?? "  ",
        eol: text.includes("\r\n") ? "\r\n" : "\n",
        finalEol: /\n$/.test(text),
    }
}

/** The text of the package.json, with its original indentation and line endings. */
export function serializePackage(pkg: PackageFile): string {
    const text = JSON.stringify(pkg.json, null, pkg.indent).replace(/\n/g, pkg.eol)
    return pkg.finalEol ? text + pkg.eol : text
}

/** "@tolokoban/ui" → "tolokoban.ui"; anything else → null. */
export function newName(name: unknown): string | null {
    return typeof name === "string" && name.startsWith(OLD_SCOPE) && name.length > OLD_SCOPE.length
        ? NEW_PREFIX + name.slice(OLD_SCOPE.length)
        : null
}

/** Specs that don't come from a registry: "file:", "link:", "workspace:", git, URLs, paths. */
const isLocalSpec = (spec: string) => /^[a-z+]+:/i.test(spec) || spec.includes("/") || spec.startsWith(".")

/**
 * The new spec of a dependency (`key` → `spec`), or null if it is not a
 * dependency on an "@tolokoban/*" package resolved by a registry.
 *
 *   "@tolokoban/ui": "^0.9.0"                 → "npm:tolokoban.ui@^0.9.0"
 *   "ui": "npm:@tolokoban/ui@^0.9.0"          → "npm:tolokoban.ui@^0.9.0"
 *
 * The dependency keeps its name in node_modules: the source code
 * (`import … from "@tolokoban/ui"`) does not change.
 */
function newSpec(key: string, spec: string): { target: string; spec: string } | "local" | null {
    const alias = spec.match(/^npm:(@tolokoban\/[^@]+)(?:@(.*))?$/)
    if (alias) {
        const target = newName(alias[1])
        return target ? { target, spec: `npm:${target}@${alias[2] || "*"}` } : null
    }
    const target = newName(key)
    if (!target) return null
    // Already an alias ("npm:tolokoban.ui@^0.9.0" or to another package): leave it.
    if (spec.startsWith("npm:")) return null
    if (isLocalSpec(spec)) return "local"
    return { target, spec: `npm:${target}@${spec.trim() || "*"}` }
}

/** Rename the package and its dependencies (mutates `pkg.json`). */
export function migratePackage(pkg: PackageFile): MigrationResult {
    const result: MigrationResult = { changes: [], kept: [], dependsOn: [] }
    const { json } = pkg

    const name = newName(json.name)
    if (name) {
        result.changes.push({ where: "name", before: String(json.name), after: name })
        json.name = name
    }

    for (const field of DEP_FIELDS) {
        const deps = json[field]
        if (typeof deps !== "object" || deps === null || Array.isArray(deps)) continue
        for (const [key, spec] of Object.entries(deps as Json)) {
            if (typeof spec !== "string") continue
            const migrated = newSpec(key, spec)
            if (migrated === null) {
                // Already migrated?
                const target = spec.match(/^npm:(tolokoban\.[^@]+)/)?.[1]
                if (target) result.dependsOn.push(target)
                continue
            }
            const where = `${field}.${key}`
            if (migrated === "local") {
                result.kept.push({ where, before: spec, after: spec })
                continue
            }
            result.dependsOn.push(migrated.target)
            ;(deps as Json)[key] = migrated.spec
            result.changes.push({ where, before: spec, after: migrated.spec })
        }
    }

    // A "tolokoban.*" package must never be published on npmjs.org, where the
    // name is free: publishConfig wins over every .npmrc. Even if "private",
    // in case it stops being private one day.
    if (typeof json.name === "string" && json.name.startsWith(NEW_PREFIX)) {
        const current = json.publishConfig
        const isObject = typeof current === "object" && current !== null && !Array.isArray(current)
        const config: Json = isObject ? (current as Json) : {}
        if (config.registry !== REGISTRY) {
            const before = config.registry === undefined ? "(none)" : String(config.registry)
            result.changes.push({ where: "publishConfig.registry", before, after: REGISTRY })
            config.registry = REGISTRY
            json.publishConfig = config
        }
    }

    result.dependsOn = [...new Set(result.dependsOn)].sort()
    return result
}

/** All the dependencies ([name, spec]), in every dependency field. */
export function dependencyEntries(pkg: PackageFile): [string, string][] {
    const entries: [string, string][] = []
    for (const field of DEP_FIELDS) {
        const deps = pkg.json[field]
        if (typeof deps !== "object" || deps === null || Array.isArray(deps)) continue
        for (const [name, spec] of Object.entries(deps as Json)) {
            if (typeof spec === "string") entries.push([name, spec])
        }
    }
    return entries
}

/** The names of all the dependencies, in every dependency field. */
export function dependencyNames(pkg: PackageFile): string[] {
    return dependencyEntries(pkg).map(([name]) => name)
}
