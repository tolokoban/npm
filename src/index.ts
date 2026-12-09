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
 * 3. writes the npm.tolokoban.org block of the .npmrc.
 */
import { existsSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { bold, cyan, dim, green, magenta, red, yellow } from "./colors.js"
import { migrateNpmrc } from "./npmrc.js"
import { type Change, REGISTRY, migratePackage, readPackage, serializePackage } from "./package.js"

const USAGE = `${bold("npx tolokoban.npm")} [--dry-run]

Moves the project of the current folder (its ${cyan("package.json")}) to npm.tolokoban.org:
  - renames the package ${yellow("@tolokoban/x")} to ${green("tolokoban.x")};
  - rewrites the dependencies on ${yellow("@tolokoban/x")} as ${green('"npm:tolokoban.x@<range>"')} aliases,
    so the imports don't change;
  - writes the npm.tolokoban.org block of the ${cyan(".npmrc")} (other lines are kept).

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
    const npmrc = migrateNpmrc(pkg, dir)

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
