#!/usr/bin/env node
/**
 * npx tolokoban.npm [--dry-run]
 *
 * Moves the project of the current folder from "@tolokoban/*" to the
 * "tolokoban.*" packages of npm.tolokoban.org:
 *
 * 1. renames the package "@tolokoban/x" to "tolokoban.x";
 * 2. rewrites the dependencies on "@tolokoban/x" as npm aliases:
 *      "@tolokoban/ui": "^0.9.0"  →  "@tolokoban/ui": "npm:tolokoban.ui@^0.9.0"
 *    so the source code (`import … from "@tolokoban/ui"`) does not change;
 * 3. writes the npm.tolokoban.org block of the .npmrc, with one line per
 *    scope found in the whole dependency tree.
 */
import { existsSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { bold, cyan, dim, green, magenta, red, yellow } from "./colors.js"
import { foreignScopes, isWalked, migrateNpmrc } from "./npmrc.js"
import {
    type Change,
    type PackageFile,
    REGISTRY,
    dependencyEntries,
    migratePackage,
    readPackage,
    serializePackage,
} from "./package.js"
import { CACHE_FILE, type TreeResult, dependencyTree } from "./tree.js"

const USAGE = `${bold("npx tolokoban.npm")} [--dry-run]

Moves the project of the current folder (its ${cyan("package.json")}) to npm.tolokoban.org:
  - renames the package ${yellow("@tolokoban/x")} to ${green("tolokoban.x")};
  - rewrites the dependencies on ${yellow("@tolokoban/x")} as ${green('"npm:tolokoban.x@<range>"')} aliases,
    so the imports don't change;
  - writes the npm.tolokoban.org block of the ${cyan(".npmrc")} (other lines are kept),
    with every scope of the dependency tree (cached in ${dim(CACHE_FILE)}).

  ${bold("--dry-run")}   show the changes, write nothing`

function parseArgs(args: string[]): { dryRun: boolean } {
    let dryRun = false
    for (const arg of args) {
        if (arg === "--dry-run" || arg === "-n") dryRun = true
        else if (arg === "--help" || arg === "-h") {
            console.log(USAGE)
            process.exit(0)
        } else fail(`Unknown argument: ${arg}\n\n${USAGE}`)
    }
    return { dryRun }
}

function fail(message: string): never {
    console.error(`${red(bold("Error:"))} ${message}`)
    process.exit(1)
}

const showChange = ({ where, before, after }: Change) =>
    console.log(`  ${cyan(where)}: ${yellow(before)} ${dim("→")} ${green(after)}`)

/** The "tolokoban.*" packages that npm.tolokoban.org doesn't have; null if it can't be asked. */
async function missingPackages(names: string[]): Promise<string[] | null> {
    try {
        const answers = await Promise.all(
            names.map(async (name) => {
                const response = await fetch(`${REGISTRY}${name}`, { signal: AbortSignal.timeout(10_000) })
                if (response.status !== 404 && !response.ok) throw new Error(`${response.status}`)
                return response.status === 404 ? name : null
            })
        )
        return answers.filter((name): name is string => name !== null)
    } catch {
        return null
    }
}

/** The dependency tree of `pkg`, with a progress line on a terminal. */
async function readTree(pkg: PackageFile, dir: string): Promise<TreeResult> {
    const foreign = foreignScopes(dir)
    const tty = Boolean(process.stdout.isTTY)
    let last = 0
    const tree = await dependencyTree(
        dependencyEntries(pkg),
        (name) => !isWalked(name, foreign),
        (packages) => {
            if (!tty || Date.now() - last < 100) return
            last = Date.now()
            process.stdout.write(`\r${dim(`Reading the dependency tree: ${packages} packages...`)}`)
        }
    )
    if (tty) process.stdout.write("\r\x1b[K")
    return tree
}

async function main() {
    const { dryRun } = parseArgs(process.argv.slice(2))
    const dir = process.cwd()
    const file = join(dir, "package.json")
    if (!existsSync(file)) fail(`no ${cyan("package.json")} in ${dir}`)

    let pkg
    try {
        pkg = readPackage(file)
    } catch (error) {
        fail(`can't read ${cyan("package.json")}: ${error instanceof Error ? error.message : error}`)
    }

    console.log(`${magenta(bold("tolokoban.npm"))} ${dim(dir)}\n`)

    const { changes, kept, dependsOn } = migratePackage(pkg)
    const tree = await readTree(pkg, dir)
    const npmrc = migrateNpmrc(pkg, dir, tree)

    console.log(bold("package.json"))
    if (changes.length === 0) console.log(`  ${dim("nothing to change")}`)
    changes.forEach(showChange)
    for (const { where, before } of kept) {
        console.log(`  ${cyan(where)}: ${yellow(before)} ${dim("(kept: not resolved by a registry)")}`)
    }

    console.log(`\n${bold(".npmrc")}${npmrc.created ? green(" (new)") : ""}`)
    if (npmrc.content === null) console.log(`  ${dim("nothing to change")}`)
    else {
        console.log(`  ${cyan("registry")}=${green(REGISTRY)}`)
        console.log(`  ${npmrc.scopes.length} scope${npmrc.scopes.length === 1 ? "" : "s"} from npmjs.org: ${npmrc.scopes.map(green).join(dim(", "))}`)
    }
    const fromCache = tree.fetched === 0 ? "all from the cache" : `${tree.fetched} downloaded, the rest from the cache`
    console.log(`  ${dim(`dependency tree: ${tree.packages} packages (${fromCache})`)}`)
    if (tree.failed.length > 0) {
        const shown = tree.failed.slice(0, 5).map(yellow).join(dim(", "))
        const more = tree.failed.length > 5 ? dim(` and ${tree.failed.length - 5} more`) : ""
        console.log(`  ${yellow("!")} Could not read the dependencies of ${shown}${more}: some scopes may be missing.`)
    }
    if (npmrc.otherScopes.length > 0) {
        console.log(`  ${dim("kept on their own registry:")} ${npmrc.otherScopes.map(yellow).join(dim(", "))}`)
    }

    if (dependsOn.length > 0) {
        const missing = await missingPackages(dependsOn)
        if (missing === null) {
            console.log(`\n${yellow("!")} Could not reach ${REGISTRY} to check the dependencies.`)
        } else if (missing.length > 0) {
            console.log(`\n${yellow(bold("!"))} Not published on npm.tolokoban.org yet: ${missing.map(yellow).join(", ")}`)
            console.log(`  ${dim("Publish them before running npm install here.")}`)
        }
    }

    const nothing = changes.length === 0 && npmrc.content === null
    if (nothing) {
        console.log(`\n${green("✓")} Already on npm.tolokoban.org.`)
        return
    }
    if (dryRun) {
        console.log(`\n${yellow("Dry run:")} nothing was written.`)
        return
    }

    if (changes.length > 0) writeFileSync(file, serializePackage(pkg))
    if (npmrc.content !== null) writeFileSync(npmrc.file, npmrc.content)
    const written = [changes.length > 0 ? file : null, npmrc.content !== null ? npmrc.file : null]
        .filter((path): path is string => path !== null)
        .map((path) => cyan(relative(dir, path)))
    console.log(`\n${green("✓")} Updated ${written.join(" and ")}.`)
    if (changes.length > 0) {
        console.log(`  Now run ${bold("npm install")} (or ${bold("pnpm install")}) to update the lockfile.`)
    }
}

main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)))
