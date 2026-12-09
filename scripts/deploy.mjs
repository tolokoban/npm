/**
 * Upload the content of `www/` to the server through SFTP.
 *
 * 1. Upload `www/maintenance.php` as `index.php`: the site answers 503.
 * 2. Upload every other file of `www/`.
 * 3. Upload `www/index.php` last: the site is back.
 *
 * The remote `storage/` folder (the published packages) is never touched.
 *
 * Connection settings come from `deploy.json`. The password is asked for
 * at each run. On the first connection, the server's host key fingerprint
 * is shown and, once you accept it, saved in `deploy.json` so that later
 * connections to a different server are refused.
 *
 * Finally, the script checks that the web server lets scoped package names
 * ("@scope%2fname") reach PHP.
 */
import SftpClient from "ssh2-sftp-client"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"

const WWW = fileURLToPath(new URL("../www/", import.meta.url))
const CONFIG_FILE = fileURLToPath(new URL("../deploy.json", import.meta.url))
const config = JSON.parse(readFileSync(CONFIG_FILE, "utf8"))

if (!config.remoteDir) {
    console.error(
        `Set "remoteDir" in deploy.json: the remote folder served at https://npm.tolokoban.org/`
    )
    process.exit(1)
}

/** Read a line from the terminal, without echoing it if `hidden`. */
function ask(question, hidden = false) {
    const { stdin, stdout } = process
    if (!stdin.isTTY) {
        console.error("This script needs an interactive terminal.")
        process.exit(1)
    }
    return new Promise((resolve) => {
        stdout.write(question)
        stdin.setRawMode(true)
        stdin.setEncoding("utf8")
        stdin.resume()
        let answer = ""
        const onData = (chunk) => {
            for (const char of chunk) {
                if (char === "\r" || char === "\n") {
                    stdin.setRawMode(false)
                    stdin.pause()
                    stdin.off("data", onData)
                    stdout.write("\n")
                    resolve(answer)
                    return
                }
                if (char === "\u0003") {
                    stdout.write("\n")
                    process.exit(130)
                }
                if (char === "\u007f" || char === "\b") {
                    if (answer.length > 0) {
                        answer = answer.slice(0, -1)
                        if (!hidden) stdout.write("\b \b")
                    }
                    continue
                }
                answer += char
                if (!hidden) stdout.write(char)
            }
        }
        stdin.on("data", onData)
    })
}

/** Relative paths ("a/b.php", with "/") of all the files in `dir`. */
function listFiles(dir) {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
        .filter((path) => path !== "storage" && !path.startsWith("storage/"))
        .sort()
}

/**
 * Apache refuses URLs containing "%2f" unless `AllowEncodedSlashes` is set
 * in the server config. In that case, scoped packages cannot work.
 */
async function checkEncodedSlashes() {
    const url = `${config.url.replace(/\/+$/, "")}/@tolokoban%2fdeploy-check`
    try {
        const response = await fetch(url, { redirect: "manual" })
        const type = response.headers.get("content-type") ?? ""
        if (response.status === 302 || type.includes("application/json")) {
            console.log("Scoped package names reach PHP: OK.")
            return
        }
        console.warn(
            `\nWARNING: ${url} answered ${response.status} (${type}) without calling PHP.\n` +
                "The web server refuses encoded slashes, so scoped packages (@tolokoban/...)\n" +
                "won't work. \"AllowEncodedSlashes NoDecode\" must be set in the vhost config."
        )
    } catch (error) {
        console.warn(`\nCould not check ${url}: ${error.message ?? error}`)
    }
}

/** Accept only the known host key; ask the user on the first connection. */
function hostVerifier(hexHash, callback) {
    // Same format as `ssh-keygen -lf`: "SHA256:" + unpadded base64.
    const fingerprint = `SHA256:${Buffer.from(hexHash, "hex").toString("base64").replace(/=+$/, "")}`
    if (config.hostKey) {
        if (fingerprint === config.hostKey) return callback(true)
        console.error(
            `\nThe host key of ${config.host} has CHANGED!\n` +
                `  expected: ${config.hostKey}\n  received: ${fingerprint}\n` +
                `If this change is expected, empty "hostKey" in deploy.json and run again.`
        )
        return callback(false)
    }
    console.log(`\nFirst connection to ${config.host}.\nHost key fingerprint: ${fingerprint}`)
    ask("Trust this server? (y/N) ").then((answer) => {
        const trusted = answer.trim().toLowerCase() === "y"
        if (trusted) {
            config.hostKey = fingerprint
            writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 4)}\n`)
            console.log("Fingerprint saved in deploy.json.")
        }
        callback(trusted)
    })
}

const password = await ask(`Password for ${config.username}@${config.host}: `, true)
const sftp = new SftpClient()
let inMaintenance = false
try {
    await sftp.connect({
        host: config.host,
        port: config.port,
        username: config.username,
        password,
        hostHash: "sha256",
        hostVerifier,
        readyTimeout: 60000,
    })
    const root = config.remoteDir.replace(/\/+$/, "")
    const createdDirs = new Set()
    const upload = async (local, remote) => {
        console.log(`  ${remote}`)
        const target = `${root}/${remote}`
        const dir = target.slice(0, target.lastIndexOf("/"))
        if (dir && !createdDirs.has(dir)) {
            if (!(await sftp.exists(dir))) await sftp.mkdir(dir, true)
            createdDirs.add(dir)
        }
        await sftp.put(join(WWW, local), target)
    }

    console.log("Maintenance mode...")
    await upload("maintenance.php", "index.php")
    inMaintenance = true

    console.log("Uploading files...")
    for (const file of listFiles(WWW)) {
        if (file !== "index.php") await upload(file, file)
    }

    console.log("Back online...")
    await upload("index.php", "index.php")
    inMaintenance = false
    console.log("Done.")
    await checkEncodedSlashes()
} catch (error) {
    console.error(`\n${error.message ?? error}`)
    if (inMaintenance) {
        console.error("\nThe site is still in maintenance mode: run `npm run deploy` again.")
    }
    process.exitCode = 1
} finally {
    await sftp.end().catch(() => {})
}
