/**
 * Publish the CLI of `src/` on npm.tolokoban.org as "tolokoban.npm",
 * to be used as `npx tolokoban.npm`.
 *
 *   npm run deploy               publish the next patch version
 *   npm run deploy -- 2.0.0      publish this version
 *
 * 1. Empties `dist/` and compiles `src/` into it (`npm run build`, which also
 *    copies `src/README.md`).
 * 2. Asks npm.tolokoban.org for the latest version of "tolokoban.npm" and
 *    picks the next patch version (1.0.0 for the first publication).
 * 3. Writes `dist/package.json` and publishes `dist/`. The token comes from
 *    `~/.npmrc` (see `npm run token`).
 */
import { execFileSync } from "node:child_process"
import { chmodSync, rmSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const NAME = "tolokoban.npm"
const REGISTRY = "https://npm.tolokoban.org/"
const ROOT = fileURLToPath(new URL("..", import.meta.url))
const DIST = fileURLToPath(new URL("../dist/", import.meta.url))

const useColor = process.stdout.isTTY && !process.env.NO_COLOR
const style = (code) => (text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text)
const bold = style(1)
const cyan = style(36)
const green = style(32)
const red = style(31)
const step = (text) => console.log(`${cyan("▶")} ${bold(text)}`)

/** "1.2.3" → "1.2.4" (a pre-release "1.2.3-beta.1" → "1.2.3"). */
function nextPatch(version) {
    const match = version.match(/^(\d+)\.(\d+)\.(\d+)(-.*)?$/)
    if (!match) throw new Error(`Can't bump the version "${version}": give one, e.g. npm run deploy -- 1.0.0`)
    const [, major, minor, patch, pre] = match
    return pre ? `${major}.${minor}.${patch}` : `${major}.${minor}.${Number(patch) + 1}`
}

async function latestVersion() {
    const response = await fetch(`${REGISTRY}${NAME}`)
    if (response.status === 404) return null
    if (!response.ok) throw new Error(`${REGISTRY}${NAME} answered ${response.status}`)
    const packument = await response.json()
    return packument["dist-tags"]?.latest ?? null
}

try {
    const forced = process.argv[2]
    if (forced !== undefined && !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(forced)) {
        throw new Error(`Invalid version "${forced}". Usage: npm run deploy [-- <version>]`)
    }

    step("Compiling src/ into dist/...")
    rmSync(DIST, { recursive: true, force: true })
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" })
    chmodSync(`${DIST}index.js`, 0o755)

    step(`Looking for the latest version of ${NAME}...`)
    const latest = await latestVersion()
    const version = forced ?? (latest ? nextPatch(latest) : "1.0.0")
    console.log(`  ${latest ? `latest: ${latest}, ` : "never published, "}publishing ${green(version)}`)

    writeFileSync(
        `${DIST}package.json`,
        `${JSON.stringify(
            {
                name: NAME,
                version,
                description: "Move a project from @tolokoban/* to the tolokoban.* packages of npm.tolokoban.org",
                type: "module",
                bin: { [NAME]: "index.js" },
                engines: { node: ">=20" },
                author: "Tolokoban",
                license: "GPL-3.0",
            },
            null,
            4
        )}\n`
    )

    step(`Publishing ${NAME}@${version} on ${REGISTRY}...`)
    execFileSync("npm", ["publish", "--registry", REGISTRY], { cwd: DIST, stdio: "inherit" })
    console.log(`\n${green("✓")} Published. In a project: ${bold(`npx --registry=${REGISTRY} ${NAME}`)}`)
} catch (error) {
    console.error(`\n${red("✗")} ${error instanceof Error ? error.message : error}`)
    process.exitCode = 1
}
