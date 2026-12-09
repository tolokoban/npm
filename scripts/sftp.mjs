/**
 * Shared helpers for the scripts that talk to the server:
 * settings from `deploy.json`, terminal prompts and the SFTP connection.
 *
 * The password is asked for at each run. On the first connection, the
 * server's host key fingerprint is shown and, once accepted, saved in
 * `deploy.json`: later connections to a server with another key are refused.
 */
import SftpClient from "ssh2-sftp-client"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const CONFIG_FILE = fileURLToPath(new URL("../deploy.json", import.meta.url))

export const config = JSON.parse(readFileSync(CONFIG_FILE, "utf8"))

if (!config.remoteDir) {
    console.error(`Set "remoteDir" in deploy.json: the remote folder served at ${config.url}/`)
    process.exit(1)
}

/** Remote folder, without trailing "/". */
export const remoteRoot = config.remoteDir.replace(/\/+$/, "")

/** Public URL of the registry, without trailing "/". */
export const publicUrl = config.url.replace(/\/+$/, "")

/** Read a line from the terminal, without echoing it if `hidden`. */
export function ask(question, hidden = false) {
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

/** Ask a yes/no question; "no" is the default. */
export async function confirm(question) {
    const answer = await ask(`${question} (y/N) `)
    return answer.trim().toLowerCase() === "y"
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
    confirm("Trust this server?").then((trusted) => {
        if (trusted) {
            config.hostKey = fingerprint
            writeFileSync(CONFIG_FILE, `${JSON.stringify(config, null, 4)}\n`)
            console.log("Fingerprint saved in deploy.json.")
        }
        callback(trusted)
    })
}

/** Ask for the password and open an SFTP connection. */
export async function connect() {
    const password = await ask(`Password for ${config.username}@${config.host}: `, true)
    const sftp = new SftpClient()
    await sftp.connect({
        host: config.host,
        port: config.port,
        username: config.username,
        password,
        hostHash: "sha256",
        hostVerifier,
        readyTimeout: 60000,
    })
    return sftp
}
