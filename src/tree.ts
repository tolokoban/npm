/**
 * Walk the whole dependency tree of a package, as npm would install it,
 * to find every package name (and so every scope) it needs.
 *
 * The metadata comes from npmjs.org (npm.tolokoban.org for "tolokoban.*").
 * To ask for each package only once, a cache is kept in
 * ~/.cache/tolokoban.npm/dependencies.json ($XDG_CACHE_HOME if set):
 *   - the dependencies of "name@version", forever (a published version never changes);
 *   - the version picked for "name@range", for one day (new versions get published).
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { NEW_PREFIX, REGISTRY } from "./package.js"
import { maxSatisfying, parseRange, parseVersion, satisfies } from "./semver.js"

export const NPMJS = "https://registry.npmjs.org/"
export const CACHE_FILE = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "tolokoban.npm", "dependencies.json")

const CACHE_VERSION = 1
const RANGE_TTL = 24 * 60 * 60 * 1000
const CONCURRENCY = 16
const TIMEOUT = 30_000
/** The fields of a dependency's package.json that npm installs (devDependencies are not). */
const INSTALLED_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const

type Dependency = [name: string, spec: string]

interface Cache {
    version: number
    /** "name@range" → [version, time it was picked]. */
    ranges: Record<string, [string, number]>
    /** "name@version" → its dependencies. */
    deps: Record<string, Dependency[]>
}

interface Manifest {
    dependencies?: Record<string, unknown>
    optionalDependencies?: Record<string, unknown>
    peerDependencies?: Record<string, unknown>
    peerDependenciesMeta?: Record<string, { optional?: boolean } | undefined>
}

interface Packument {
    "dist-tags"?: Record<string, string>
    versions?: Record<string, Manifest>
}

export interface TreeResult {
    /** Names of all the packages of the tree (the roots included). */
    names: Set<string>
    /** Number of distinct "name@version" in the tree. */
    packages: number
    /** Number of packages whose metadata had to be downloaded. */
    fetched: number
    /** "name@spec" that could not be resolved. */
    failed: string[]
}

function loadCache(): Cache {
    try {
        const cache = JSON.parse(readFileSync(CACHE_FILE, "utf8")) as Cache
        if (cache.version === CACHE_VERSION && cache.ranges && cache.deps) return cache
    } catch {
        // No cache yet, or an unreadable one: start again.
    }
    return { version: CACHE_VERSION, ranges: {}, deps: {} }
}

function saveCache(cache: Cache) {
    const now = Date.now()
    for (const [key, [, time]] of Object.entries(cache.ranges)) {
        if (now - time > RANGE_TTL) delete cache.ranges[key]
    }
    try {
        mkdirSync(dirname(CACHE_FILE), { recursive: true })
        const tmp = `${CACHE_FILE}.${process.pid}.tmp`
        writeFileSync(tmp, JSON.stringify(cache))
        renameSync(tmp, CACHE_FILE)
    } catch {
        // The cache is only there to go faster.
    }
}

/** At most `max` tasks at a time. */
function limiter(max: number) {
    let active = 0
    const queue: (() => void)[] = []
    return async <T>(task: () => Promise<T>): Promise<T> => {
        if (active >= max) await new Promise<void>((resolve) => queue.push(resolve))
        else active++
        try {
            return await task()
        } finally {
            const next = queue.shift()
            if (next) next()
            else active--
        }
    }
}

/**
 * The package really fetched for `name: spec`, or null if it doesn't come
 * from a registry ("file:", "workspace:", git, URL, "user/repo"…).
 *   "foo": "npm:bar@^1.0.0" → { name: "bar", spec: "^1.0.0" }
 */
function target(name: string, spec: string): { name: string; spec: string } | null {
    const text = spec.trim()
    const alias = text.match(/^npm:((?:@[^/@]+\/)?[^@]+)(?:@(.*))?$/)
    if (alias) return { name: alias[1] ?? name, spec: alias[2]?.trim() || "*" }
    if (/^[a-z+]+:/i.test(text) || text.includes("/")) return null
    return { name, spec: text || "*" }
}

function installedDependencies(manifest: Manifest): Dependency[] {
    const deps: Dependency[] = []
    for (const field of INSTALLED_FIELDS) {
        for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
            if (typeof spec !== "string") continue
            // npm doesn't install the optional peer dependencies.
            if (field === "peerDependencies" && manifest.peerDependenciesMeta?.[name]?.optional) continue
            deps.push([name, spec])
        }
    }
    return deps
}

/** The version npm would pick for `spec` (a range or a dist-tag). */
function pick(packument: Packument, spec: string): string | null {
    const tags = packument["dist-tags"] ?? {}
    const tagged = tags[spec]
    if (tagged) return tagged
    const range = parseRange(spec)
    if (!range) return null
    // Like npm: "latest" if it is in the range, else the highest version in it.
    if (tags.latest && satisfies(tags.latest, range)) return tags.latest
    return maxSatisfying(Object.keys(packument.versions ?? {}), range)
}

/**
 * Walk the tree of `roots` (the dependencies of the project, with every field).
 * The packages for which `skip` answers true are not walked, nor fetched.
 */
export async function dependencyTree(
    roots: Dependency[],
    skip: (name: string) => boolean,
    onProgress?: (packages: number) => void
): Promise<TreeResult> {
    const cache = loadCache()
    const now = Date.now()
    const limit = limiter(CONCURRENCY)
    const packuments = new Map<string, Promise<Packument>>()
    const seen = new Set<string>()
    const expanded = new Set<string>()
    const names = new Set<string>()
    const failed = new Set<string>()
    let fetched = 0
    /** Set at the first network error, so as not to wait for every timeout. */
    let offline = false

    const fetchPackument = (name: string) =>
        limit(async () => {
            if (offline) throw new Error("offline")
            const registry = name.startsWith(NEW_PREFIX) ? REGISTRY : NPMJS
            let response: Response
            try {
                response = await fetch(registry + name.replace("/", "%2f"), {
                    headers: { accept: "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8" },
                    signal: AbortSignal.timeout(TIMEOUT),
                })
            } catch (error) {
                offline = true
                throw error
            }
            if (!response.ok) throw new Error(`${name}: ${response.status}`)
            const packument = (await response.json()) as Packument
            fetched++
            return packument
        })

    const packument = (name: string) => {
        let promise = packuments.get(name)
        if (!promise) {
            promise = fetchPackument(name)
            packuments.set(name, promise)
        }
        return promise
    }

    const resolveVersion = async (name: string, spec: string): Promise<string | null> => {
        if (parseVersion(spec) && !spec.startsWith("v")) return spec
        const key = `${name}@${spec}`
        const hit = cache.ranges[key]
        if (hit && now - hit[1] < RANGE_TTL) return hit[0]
        const version = pick(await packument(name), spec)
        if (version) cache.ranges[key] = [version, now]
        return version
    }

    const dependenciesOf = async (name: string, version: string): Promise<Dependency[]> => {
        const key = `${name}@${version}`
        const hit = cache.deps[key]
        if (hit) return hit
        const manifest = (await packument(name)).versions?.[version]
        if (!manifest) throw new Error(`${key} not found`)
        const deps = installedDependencies(manifest)
        cache.deps[key] = deps
        return deps
    }

    const visit = async (name: string, spec: string): Promise<void> => {
        const pkg = target(name, spec)
        if (!pkg || skip(pkg.name)) return
        names.add(pkg.name)
        const key = `${pkg.name}@${pkg.spec}`
        if (seen.has(key)) return
        seen.add(key)
        try {
            const version = await resolveVersion(pkg.name, pkg.spec)
            if (!version) {
                failed.add(key)
                return
            }
            const versionKey = `${pkg.name}@${version}`
            if (expanded.has(versionKey)) return
            expanded.add(versionKey)
            onProgress?.(expanded.size)
            const deps = await dependenciesOf(pkg.name, version)
            await Promise.all(deps.map(([depName, depSpec]) => visit(depName, depSpec)))
        } catch {
            failed.add(key)
        }
    }

    await Promise.all(roots.map(([name, spec]) => visit(name, spec)))
    saveCache(cache)
    return { names, packages: expanded.size, fetched, failed: [...failed].sort() }
}
