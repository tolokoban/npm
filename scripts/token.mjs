/**
 * Manage the publication tokens. Each machine has its own token, so one
 * of them can be revoked without disturbing the others.
 *
 *   npm run token                      create (or replace) the token of this machine
 *   npm run token -- --name <name>     same, with another name than the hostname
 *   npm run token -- list              list the tokens known by the server
 *   npm run token -- revoke <name>     revoke a token
 *
 * The server stores only the SHA-256 hashes of the tokens, in `tokens.json`
 * (next to `index.php`). The token itself goes to `~/.npmrc` only.
 * Before changing anything, the script says what it is about to do and asks
 * for confirmation.
 */
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { config, confirm, connect, publicUrl, remoteRoot } from "./sftp.mjs"

const NPMRC = join(homedir(), ".npmrc")
/** Key used by npm/pnpm for the token, e.g. "//npm.tolokoban.org/:_authToken". */
const AUTH_KEY = `${publicUrl.replace(/^https?:/, "")}/:_authToken`
const TOKENS_FILE = `${remoteRoot}/tokens.json`
const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/

const sha256 = (text) => createHash("sha256").update(text).digest("hex")
const errorMessage = (error) => (error instanceof Error ? error.message : String(error))

/* ---------------------------------------------------------------------- */
/* Command line                                                            */
/* ---------------------------------------------------------------------- */

function parseArgs(args) {
    const usage =
        "Usage:\n" +
        "  npm run token                    create/replace the token of this machine\n" +
        "  npm run token -- --name <name>   same, with another name than the hostname\n" +
        "  npm run token -- list            list the tokens\n" +
        "  npm run token -- revoke <name>   revoke a token"
    const fail = (message) => {
        console.error(`${message}\n\n${usage}`)
        process.exit(1)
    }
    const checkName = (name) => {
        if (!name) fail("Missing token name.")
        if (!NAME_RE.test(name)) fail(`Invalid name "${name}": use letters, digits, ".", "_" and "-".`)
        return name
    }
    if (args[0] === "list" && args.length === 1) return { command: "list" }
    if (args[0] === "revoke" && args.length === 2) return { command: "revoke", name: checkName(args[1]) }
    if (args.length === 0) {
        return { command: "create", name: checkName(hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/g, "-")) }
    }
    if (args[0] === "--name" && args.length === 2) return { command: "create", name: checkName(args[1]) }
    if (args[0] === "--help" || args[0] === "-h") {
        console.log(usage)
        process.exit(0)
    }
    fail(`Unknown arguments: ${args.join(" ")}`)
}

/* ---------------------------------------------------------------------- */
/* ~/.npmrc                                                                */
/* ---------------------------------------------------------------------- */

function readNpmrcLines() {
    if (!existsSync(NPMRC)) return []
    const lines = readFileSync(NPMRC, "utf8").split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    return lines
}

const isAuthLine = (line) => line.trim().startsWith(`${AUTH_KEY}=`)

/** The token currently in ~/.npmrc for this registry, if any. */
function currentToken() {
    const line = readNpmrcLines().find(isAuthLine)
    return line ? line.slice(line.indexOf("=") + 1).trim() : null
}

/** Set (or remove, if `token` is null) the token line of ~/.npmrc. */
function writeNpmrcToken(token) {
    const lines = readNpmrcLines().filter((line) => token !== null || !isAuthLine(line))
    if (token !== null) {
        const line = `${AUTH_KEY}=${token}`
        const index = lines.findIndex(isAuthLine)
        if (index > -1) lines[index] = line
        else lines.push(line)
    }
    // If ~/.npmrc is a symlink (dotfiles), update its target, not the link.
    const file = existsSync(NPMRC) ? realpathSync(NPMRC) : NPMRC
    const temp = `${file}.tmp-${process.pid}`
    writeFileSync(temp, lines.length > 0 ? `${lines.join("\n")}\n` : "", { mode: 0o600 })
    renameSync(temp, file)
    chmodSync(file, 0o600)
}

/* ---------------------------------------------------------------------- */
/* Remote tokens.json                                                      */
/* ---------------------------------------------------------------------- */

async function readTokens(sftp) {
    if (!(await sftp.exists(TOKENS_FILE))) return {}
    const tokens = JSON.parse((await sftp.get(TOKENS_FILE)).toString("utf8"))
    if (typeof tokens !== "object" || tokens === null || Array.isArray(tokens)) {
        throw new Error(`${TOKENS_FILE} is corrupted.`)
    }
    return tokens
}

/** Upload under a temporary name, then rename: never a half-written file. */
async function writeTokens(sftp, tokens) {
    const temp = `${TOKENS_FILE}.uploading`
    await sftp.put(Buffer.from(`${JSON.stringify(tokens, null, 4)}\n`, "utf8"), temp)
    try {
        await sftp.posixRename(temp, TOKENS_FILE)
    } catch {
        if (await sftp.exists(TOKENS_FILE)) await sftp.delete(TOKENS_FILE)
        await sftp.rename(temp, TOKENS_FILE)
    }
}

/** Name of the remote token matching the one in ~/.npmrc, if any. */
function localTokenName(tokens) {
    const token = currentToken()
    if (!token) return null
    const hash = sha256(token)
    return Object.keys(tokens).find((name) => tokens[name]?.hash === hash) ?? null
}

const describe = (tokens, name) => `"${name}" (created ${tokens[name]?.created ?? "?"})`

/* ---------------------------------------------------------------------- */
/* Commands                                                                */
/* ---------------------------------------------------------------------- */

function list(tokens) {
    const names = Object.keys(tokens).sort()
    if (names.length === 0) {
        console.log("\nNo token yet: run `npm run token` to create one for this machine.")
        return
    }
    const local = localTokenName(tokens)
    const width = Math.max(...names.map((name) => name.length))
    console.log("")
    for (const name of names) {
        const mark = name === local ? "   ← in ~/.npmrc" : ""
        console.log(`  ${name.padEnd(width)}   created ${tokens[name]?.created ?? "?"}${mark}`)
    }
}

async function create(sftp, tokens, name) {
    const others = Object.keys(tokens).filter((n) => n !== name)
    const local = localTokenName(tokens)
    console.log(`\nThis will create a new token "${name}" for ${publicUrl}/ and:\n`)
    console.log(
        tokens[name]
            ? `  1. replace the token ${describe(tokens, name)} on the server:\n` +
                  `     the CURRENT "${name}" TOKEN WILL STOP WORKING;`
            : `  1. add the token "${name}" to ${config.host}:${TOKENS_FILE};`
    )
    console.log(
        `  2. ${currentToken() ? "replace" : "add"} the line "${AUTH_KEY}=…" in ${NPMRC}` +
            (local && local !== name ? `\n     (it currently holds the token "${local}", which stays valid);` : ";")
    )
    console.log(
        others.length > 0
            ? `\nThe other tokens are not changed: ${others.sort().join(", ")}.`
            : "\nThere is no other token."
    )
    if (!(await confirm("\nContinue?"))) return false

    const token = randomBytes(32).toString("hex")
    tokens[name] = { hash: sha256(token), created: new Date().toISOString().slice(0, 10) }
    await writeTokens(sftp, tokens)
    console.log(`Updated ${TOKENS_FILE}.`)
    writeNpmrcToken(token)
    console.log(`Updated ${NPMRC}.`)
    await checkToken(token)
    return true
}

async function revoke(sftp, tokens, name) {
    if (!tokens[name]) {
        console.error(`\nThere is no token "${name}". Run \`npm run token -- list\`.`)
        process.exitCode = 1
        return false
    }
    const isLocal = localTokenName(tokens) === name
    console.log(`\nThis will revoke the token ${describe(tokens, name)}:`)
    console.log(`  - remove it from ${config.host}:${TOKENS_FILE}: it will stop working;`)
    if (isLocal) console.log(`  - remove it from ${NPMRC}, since it is the token of this machine.`)
    if (!(await confirm("\nContinue?"))) return false

    delete tokens[name]
    await writeTokens(sftp, tokens)
    console.log(`Updated ${TOKENS_FILE}.`)
    if (isLocal) {
        writeNpmrcToken(null)
        console.log(`Updated ${NPMRC}.`)
    }
    return true
}

async function checkToken(token) {
    try {
        const response = await fetch(`${publicUrl}/-/whoami`, {
            headers: { Authorization: `Bearer ${token}` },
        })
        const body = await response.text()
        if (response.ok) console.log(`Check: the server accepts the new token (${body}).`)
        else console.warn(`\nWARNING: the server refused the new token: ${response.status} ${body}`)
    } catch (error) {
        console.warn(`\nCould not check the token: ${errorMessage(error)}`)
    }
}

/* ---------------------------------------------------------------------- */

const args = parseArgs(process.argv.slice(2))
let sftp
try {
    sftp = await connect()
    const tokens = await readTokens(sftp)
    if (args.command === "list") list(tokens)
    else {
        const done =
            args.command === "create"
                ? await create(sftp, tokens, args.name)
                : await revoke(sftp, tokens, args.name)
        if (!done && process.exitCode !== 1) console.log("Cancelled: nothing was changed.")
    }
} catch (error) {
    console.error(`\n${errorMessage(error)}`)
    process.exitCode = 1
} finally {
    await sftp?.end().catch(() => {})
}
