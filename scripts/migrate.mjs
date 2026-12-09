/**
 * Move the "@tolokoban/*" packages to npm.tolokoban.org, as "tolokoban.*".
 *
 *   npm run migrate                       show what would change (nothing is written)
 *   npm run migrate -- --apply            do it (asks for confirmation first)
 *   npm run migrate -- --root <folder>    crawl another folder than ~/Code/github
 *
 * 1. Finds every package.json that git does not ignore, in every git
 *    repository under the root folder (node_modules folders are skipped).
 * 2. Renames the packages "@tolokoban/<x>" to "tolokoban.<x>".
 * 3. Rewrites the dependencies on these packages as npm aliases:
 *        "@tolokoban/ui": "^0.9.0"  →  "@tolokoban/ui": "npm:tolokoban.ui@^0.9.0"
 *    The dependency keeps its old name in node_modules, so the source code
 *    (`import … from "@tolokoban/ui"`) does not change. "file:", "link:",
 *    "workspace:", git and URL dependencies don't use a registry: they are
 *    kept as they are.
 * 4. Writes a .npmrc next to each package.json that publishes a renamed
 *    package or depends on one:
 *        registry=https://npm.tolokoban.org/
 *        @types:registry=https://registry.npmjs.org/
 *        …one line per scope used by the project…
 *    npm asks for scoped packages as "@scope%2fname", which the web server of
 *    npm.tolokoban.org refuses: scoped packages must come from npmjs.org
 *    directly. The scopes are read from package.json, the lockfiles and
 *    node_modules. Other lines of an existing .npmrc are kept.
 *
 * In each repository, everything is first committed as
 * "Before npm.tolokoban.org" (even if nothing changed, so that this commit is
 * always the point to come back to); then the changes are made and committed
 * as "After npm.tolokoban.org". Git hooks are skipped (--no-verify).
 * node_modules folders are never committed, even if .gitignore forgets them.
 *
 * Folders that are not in a git repository are reported, never changed.
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { createInterface } from "node:readline/promises"

const REGISTRY = "https://npm.tolokoban.org/"
const NPMJS = "https://registry.npmjs.org/"
const OLD_SCOPE = "@tolokoban/"
const NEW_PREFIX = "tolokoban."
const BEFORE = "Before npm.tolokoban.org"
const AFTER = "After npm.tolokoban.org"
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]
/** Always routed to npmjs.org, even if not used yet: almost every project ends up needing it. */
const BASE_SCOPES = ["@types"]
const MARK_START = "# --- npm.tolokoban.org (written by tools/npm/scripts/migrate.mjs) ---"
const MARK_END = "# --- end of npm.tolokoban.org ---"

/* ---------------------------------------------------------------------- */
/* Command line                                                            */
/* ---------------------------------------------------------------------- */

function parseArgs(args) {
    const options = { apply: false, root: join(homedir(), "Code/github") }
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--apply") options.apply = true
        else if (args[i] === "--root" && args[i + 1]) options.root = resolve(args[++i])
        else {
            console.error(`Unknown argument: ${args[i]}\nUsage: npm run migrate -- [--apply] [--root <folder>]`)
            process.exit(1)
        }
    }
    return options
}

/* ---------------------------------------------------------------------- */
/* Crawling                                                                */
/* ---------------------------------------------------------------------- */

const git = (repo, ...args) => gitInput(repo, undefined, ...args)
const gitInput = (repo, input, ...args) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", input, maxBuffer: 512 * 1024 * 1024 })

/**
 * Walk `root` (skipping node_modules and symlinks) and return the git
 * repositories found, plus the package.json files that are in no repository.
 */
function findRepos(root) {
    const repos = []
    const outside = []
    const walk = (dir, inRepo) => {
        let entries
        try {
            entries = readdirSync(dir, { withFileTypes: true })
        } catch {
            return
        }
        const isRepo = entries.some((e) => e.name === ".git")
        if (isRepo) repos.push(dir)
        const covered = inRepo || isRepo
        for (const entry of entries) {
            if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
                walk(join(dir, entry.name), covered)
            } else if (!covered && entry.isFile() && entry.name === "package.json") {
                outside.push(join(dir, entry.name))
            }
        }
    }
    walk(root, false)
    return { repos, outside }
}

/** package.json files of the repo that git does not ignore (tracked or not). */
function packageFiles(repo) {
    return git(repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard")
        .split("\0")
        .filter((path) => basename(path) === "package.json" && !path.split("/").includes("node_modules"))
        .map((path) => join(repo, path))
        .filter((file) => existsSync(file))
}

/* ---------------------------------------------------------------------- */
/* package.json                                                            */
/* ---------------------------------------------------------------------- */

function readPackage(file, repo) {
    const text = readFileSync(file, "utf8")
    const json = JSON.parse(text)
    if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error("not an object")
    return {
        file,
        repo,
        dir: dirname(file),
        json,
        indent: text.match(/^[{[]\r?\n([ \t]+)/)?.[1] ?? "    ",
        eol: text.includes("\r\n") ? "\r\n" : "\n",
        finalEol: /\n$/.test(text),
    }
}

function serialize(pkg) {
    const text = JSON.stringify(pkg.json, null, pkg.indent).replace(/\n/g, pkg.eol)
    return pkg.finalEol ? text + pkg.eol : text
}

/** "@tolokoban/ui" or "tolokoban.ui" → "ui"; anything else → null. */
function shortName(name) {
    if (typeof name !== "string") return null
    if (name.startsWith(OLD_SCOPE)) return name.slice(OLD_SCOPE.length)
    if (name.startsWith(NEW_PREFIX)) return name.slice(NEW_PREFIX.length)
    return null
}

/**
 * New spec of a dependency on "@tolokoban/<short>", or null to keep it.
 * Only the specs resolved by a registry change: ranges, versions and tags.
 */
function newSpec(spec, localNames) {
    if (typeof spec !== "string") return null
    const alias = spec.match(/^npm:@tolokoban\/([^@]+)@?(.*)$/)
    if (alias) return localNames.has(alias[1]) ? `npm:${NEW_PREFIX}${alias[1]}@${alias[2] || "*"}` : null
    if (/^[a-z+]+:/i.test(spec) || spec.includes("/") || spec.startsWith(".")) return null
    return spec.trim()
}

/** Changes to make in one package.json (mutates `pkg.json`); returns their descriptions. */
function migratePackage(pkg, localNames) {
    const changes = []
    const kept = []
    const { json } = pkg
    if (typeof json.name === "string" && json.name.startsWith(OLD_SCOPE)) {
        const name = NEW_PREFIX + json.name.slice(OLD_SCOPE.length)
        changes.push(`name: ${json.name} → ${name}`)
        json.name = name
        pkg.renamed = true
    }
    let depsChanged = false
    for (const field of DEP_FIELDS) {
        const deps = json[field]
        if (typeof deps !== "object" || deps === null) continue
        for (const [key, spec] of Object.entries(deps)) {
            const aliasTarget = typeof spec === "string" ? spec.match(/^npm:@tolokoban\/([^@]+)/)?.[1] : null
            const short = aliasTarget ?? (key.startsWith(OLD_SCOPE) ? key.slice(OLD_SCOPE.length) : null)
            if (!short || !localNames.has(short)) continue
            if (typeof spec === "string" && spec.startsWith(`npm:${NEW_PREFIX}`)) continue // Already migrated.
            const target = newSpec(spec, localNames)
            if (target === null) {
                kept.push(`${field}.${key}: "${spec}" (kept: not resolved by a registry)`)
                continue
            }
            const value = target.startsWith("npm:") ? target : `npm:${NEW_PREFIX}${short}@${target || "*"}`
            if (value === spec) continue
            changes.push(`${field}.${key}: "${spec}" → "${value}"`)
            deps[key] = value
            depsChanged = true
        }
    }
    if (json.publishConfig?.registry !== undefined && json.publishConfig.registry !== REGISTRY) {
        changes.push(`publishConfig.registry: ${json.publishConfig.registry} → ${REGISTRY}`)
        json.publishConfig.registry = REGISTRY
    }
    pkg.needsNpmrc = (pkg.renamed && json.private !== true) || depsChanged
    return { changes, kept }
}

/* ---------------------------------------------------------------------- */
/* .npmrc                                                                  */
/* ---------------------------------------------------------------------- */

const readIfExists = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "")

/** Scopes ("@babel"…) used by the project in `dir`, including the indirect dependencies. */
function scopesOf(pkg) {
    const scopes = new Set(BASE_SCOPES)
    const add = (name) => {
        const scope = name.match(/^(@[a-z0-9][\w.~-]*)\//i)?.[1]
        if (scope) scopes.add(scope.toLowerCase())
    }
    for (const field of DEP_FIELDS) Object.keys(pkg.json[field] ?? {}).forEach(add)
    const lockText = [
        readIfExists(join(pkg.dir, "package-lock.json")),
        readIfExists(join(pkg.dir, "npm-shrinkwrap.json")),
        readIfExists(join(pkg.dir, "pnpm-lock.yaml")),
        readIfExists(join(pkg.dir, "yarn.lock")),
    ].join("\n")
    for (const match of lockText.matchAll(/(?<![\w.-])(@[a-z0-9][\w.~-]*)\/[a-z0-9][\w.~-]*/gi)) add(match[0])
    try {
        for (const entry of readdirSync(join(pkg.dir, "node_modules"))) {
            if (entry.startsWith("@") && entry !== "@") add(`${entry}/x`)
        }
    } catch {
        // No node_modules.
    }
    return [...scopes].sort()
}

/** New content of the .npmrc in `pkg.dir`, or null if it does not change. */
function npmrcContent(pkg) {
    const file = join(pkg.dir, ".npmrc")
    const old = readIfExists(file)
    const eol = old.includes("\r\n") ? "\r\n" : "\n"
    // Drop our previous block, and the settings that our block replaces.
    const withoutBlock = old.replace(new RegExp(`${escape(MARK_START)}[\\s\\S]*?${escape(MARK_END)}\\r?\\n?`), "")
    const scopes = scopesOf(pkg)
    const lines = withoutBlock.split(/\r?\n/).filter((line) => {
        const key = line.split("=")[0].trim()
        if (key === "registry") return false
        const scope = key.match(/^(@[^:]+):registry$/)?.[1]
        if (!scope) return true
        // A scope routed to npm.tolokoban.org can't work: "@scope%2fname" is refused there.
        if (line.includes("npm.tolokoban.org")) return false
        return !scopes.includes(scope.toLowerCase())
    })
    while (lines.at(-1) === "") lines.pop()
    const block = [
        MARK_START,
        "# npm.tolokoban.org serves the tolokoban.* packages and redirects the other",
        "# unscoped ones to npmjs.org. Its web server refuses the scoped names",
        '# ("@scope%2fname"), so each scope used here comes straight from npmjs.org.',
        "# Installing a package of a new scope? Add its line here, or you get a 404.",
        `registry=${REGISTRY}`,
        ...scopes.map((scope) => `${scope}:registry=${NPMJS}`),
        MARK_END,
    ]
    const content = [...lines, ...(lines.length > 0 ? [""] : []), ...block, ""].join(eol)
    return content === old ? null : content
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** A literal token (not "${ENV_VAR}") must never be committed. */
const hasLiteralToken = (text) =>
    text.split(/\r?\n/).some((line) => /_(authToken|auth|password)\s*=\s*(?!\$\{)\S/.test(line))

/* ---------------------------------------------------------------------- */
/* Git                                                                     */
/* ---------------------------------------------------------------------- */

/** Reason why we must not commit in this repo now, or null. */
function repoProblem(repo) {
    for (const marker of ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
        const path = git(repo, "rev-parse", "--git-path", marker).trim()
        if (existsSync(resolve(repo, path))) return `${marker} found: a merge, rebase or cherry-pick is in progress`
    }
    return null
}

/** node_modules folders are never committed, even when .gitignore forgets them. */
const NOT_NODE_MODULES = [":(exclude,glob)**/node_modules/**", ":(exclude,glob)node_modules/**"]

/** Uncommitted files of the repo that go into the "Before" commit. */
const statusLines = (repo) =>
    git(repo, "status", "--porcelain", "--untracked-files=all", "--", ".", ...NOT_NODE_MODULES)
        .split("\n")
        .filter(Boolean)

/**
 * `git add -A`, then unstage what is in a node_modules folder. (Excluding them
 * with a pathspec in `git add` fails where .gitignore already ignores them.)
 */
function stageAll(repo) {
    git(repo, "add", "-A")
    const inNodeModules = git(repo, "diff", "--cached", "--name-only", "-z")
        .split("\0")
        .filter((path) => path.split("/").includes("node_modules"))
    if (inNodeModules.length > 0) {
        gitInput(repo, inNodeModules.join("\0"), "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul")
    }
}

function commit(repo, message, allowEmpty) {
    const args = ["commit", "--no-verify", "-q", "-m", message]
    if (allowEmpty) args.push("--allow-empty")
    git(repo, ...args)
    return git(repo, "rev-parse", "--short", "HEAD").trim()
}

const isIgnored = (repo, file) => {
    try {
        git(repo, "check-ignore", "-q", "--", file)
        return true
    } catch {
        return false
    }
}

/* ---------------------------------------------------------------------- */
/* Main                                                                    */
/* ---------------------------------------------------------------------- */

const options = parseArgs(process.argv.slice(2))
const rel = (path) => relative(options.root, path) || "."

/** Bold colors, only in a terminal (and not if NO_COLOR is set). */
const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const style = (code) => (text) => (useColor ? `\x1b[1;${code}m${text}\x1b[0m` : text)
const cyan = style(36)
const green = style(32)
const red = style(31)

console.log(`Crawling ${options.root}…`)
const { repos, outside } = findRepos(options.root)
const packages = []
for (const repo of repos) {
    let files
    try {
        files = packageFiles(repo)
    } catch (error) {
        console.warn(`  ! ${rel(repo)}: git failed, skipped (${error.message.split("\n")[0]})`)
        continue
    }
    for (const file of files) {
        try {
            packages.push(readPackage(file, repo))
        } catch (error) {
            console.warn(`  ! ${rel(file)}: invalid JSON, skipped (${error.message})`)
        }
    }
}

// Both forms, so that a second run still fixes the dependents of a package
// renamed by the first one.
const localNames = new Set(packages.map((pkg) => shortName(pkg.json.name)).filter(Boolean))
console.log(
    `${repos.length} git repositories, ${packages.length} package.json files, ` +
        `${localNames.size} @tolokoban packages: ${[...localNames].sort().join(", ")}.`
)

/** repo → [{ pkg, changes, kept, npmrc }] */
const plan = new Map()
const keptLinks = []
for (const pkg of packages) {
    const { changes, kept } = migratePackage(pkg, localNames)
    keptLinks.push(...kept.map((k) => `${rel(pkg.file)}: ${k}`))
    const npmrc = pkg.needsNpmrc ? npmrcContent(pkg) : null
    if (changes.length === 0 && npmrc === null) continue
    if (!plan.has(pkg.repo)) plan.set(pkg.repo, [])
    plan.get(pkg.repo).push({ pkg, changes, npmrc })
}

if (plan.size === 0) {
    console.log("\nNothing to change.")
    process.exit(0)
}

console.log("")
for (const [repo, items] of plan) {
    const dirty = statusLines(repo).length
    const problem = repoProblem(repo)
    console.log(cyan(rel(repo)))
    console.log(
        problem
            ? `    SKIPPED: ${problem}`
            : `    ${dirty} uncommitted file${dirty === 1 ? "" : "s"} go into "${BEFORE}"`
    )
    for (const { pkg, changes, npmrc } of items) {
        console.log(`    ${rel(pkg.file)}`)
        for (const change of changes) console.log(`      ${change}`)
        if (npmrc !== null) {
            const scopes = scopesOf(pkg)
            console.log(`      ${existsSync(join(pkg.dir, ".npmrc")) ? "update" : "create"} .npmrc: registry + ${scopes.length} scopes`)
        }
    }
}
if (keptLinks.length > 0) {
    console.log("\nKept as they are (local links, no registry involved):")
    for (const line of keptLinks) console.log(`  ${line}`)
}
if (outside.length > 0) {
    const old = outside.filter((file) => {
        try {
            return shortName(JSON.parse(readFileSync(file, "utf8")).name) !== null
        } catch {
            return false
        }
    })
    if (old.length > 0) {
        console.log("\nNot in a git repository, so NOT changed:")
        for (const file of old) console.log(`  ${rel(file)}`)
    }
}

if (!options.apply) {
    console.log("\nDry run: nothing was changed. Run `npm run migrate -- --apply` to do it.")
    process.exit(0)
}

if (!process.stdin.isTTY) {
    console.error("\n--apply needs an interactive terminal, to confirm.")
    process.exit(1)
}
const rl = createInterface({ input: process.stdin, output: process.stdout })
const answer = await rl.question(`\nCommit and change these ${plan.size} repositories? (y/N) `)
rl.close()
if (answer.trim().toLowerCase() !== "y") {
    console.log("Cancelled: nothing was changed.")
    process.exit(0)
}

const failures = []
const toPublish = []
for (const [repo, items] of plan) {
    const problem = repoProblem(repo)
    if (problem) {
        console.log(`${red(rel(repo))}: ${problem}`)
        failures.push(`${red(rel(repo))}: ${problem}`)
        continue
    }
    let before = null
    try {
        // 1. "Before": everything as it is now. Refuse to commit a literal token.
        stageAll(repo)
        const staged = git(repo, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean)
        const leaks = staged.filter((path) => basename(path) === ".npmrc" && hasLiteralToken(readIfExists(join(repo, path))))
        if (leaks.length > 0) {
            git(repo, "reset", "-q")
            throw new Error(`refusing to commit a literal token in ${leaks.join(", ")}`)
        }
        before = commit(repo, BEFORE, true)

        // 2. The changes.
        const written = []
        for (const { pkg, npmrc } of items) {
            writeFileSync(pkg.file, serialize(pkg))
            written.push(pkg.file)
            if (npmrc !== null) {
                const file = join(pkg.dir, ".npmrc")
                if (hasLiteralToken(npmrc)) throw new Error(`${rel(file)} contains a literal token`)
                writeFileSync(file, npmrc)
                if (isIgnored(repo, file)) console.warn(`  ! ${rel(file)} is ignored by git: written, not committed.`)
                else written.push(file)
            }
            if (pkg.renamed && pkg.json.private !== true) toPublish.push(`${pkg.json.name.padEnd(28)} ${rel(pkg.dir)}`)
        }

        // 3. "After".
        git(repo, "add", "--", ...written)
        const after = commit(repo, AFTER, false)
        console.log(`${green(rel(repo))}: ${before} → ${after}`)
    } catch (error) {
        const message = String(error.stderr || error.message).trim().split("\n")[0]
        const failure =
            `${red(rel(repo))}: ${message}` +
            (before ? `\n    Back to the state before: git -C "${repo}" reset --hard ${before}` : "")
        console.log(failure)
        failures.push(failure)
    }
}

if (toPublish.length > 0) {
    console.log(
        "\nPublish these packages on npm.tolokoban.org (each folder has its .npmrc), lowest-level\n" +
            "libraries first, before reinstalling the projects that depend on them:"
    )
    for (const line of toPublish) console.log(`  ${line}`)
    console.log(
        "\nThe lockfiles were not updated: run `npm install` (or pnpm) in each changed project\n" +
            "once its dependencies are published."
    )
}
if (failures.length > 0) {
    console.error(`\n${red(`FAILED (${failures.length}):`)}`)
    for (const failure of failures) console.error(`  ${failure}`)
    process.exitCode = 1
}
