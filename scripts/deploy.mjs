/**
 * Upload the content of `www/` to the server through SFTP.
 *
 * 1. Upload `www/maintenance.php` as `index.php`: the site answers 503.
 * 2. Upload every other file of `www/`.
 * 3. Upload `www/index.php` last: the site is back.
 * 4. Check that the registry answers: the "tolokoban.*" packages are served
 *    by PHP, the other ones are redirected to the upstream registry.
 *
 * The remote `storage/` folder (the published packages) and `tokens.json`
 * (managed by `npm run token`) are never touched.
 */
import { readdirSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { connect, publicUrl, remoteRoot } from "./sftp.mjs"

const WWW = fileURLToPath(new URL("../www/", import.meta.url))

/** Remote files that the deployment must never overwrite. */
const isProtected = (path) => path === "tokens.json" || path === "storage" || path.startsWith("storage/")

/** Relative paths ("a/b.php", with "/") of all the files in `dir`. */
function listFiles(dir) {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/"))
        .filter((path) => !isProtected(path))
        .sort()
}

/** One check after deployment: a warning if `url` doesn't answer as `expected` says. */
async function check(url, expected, isOk) {
    try {
        const response = await fetch(url, { redirect: "manual" })
        const type = response.headers.get("content-type") ?? ""
        const location = response.headers.get("location") ?? ""
        if (isOk(response.status, type, location)) return true
        console.warn(
            `\nWARNING: ${url} answered ${response.status} (${type || "no type"})` +
                `${location ? ` → ${location}` : ""}.\nExpected: ${expected}.`
        )
    } catch (error) {
        // fetch() only says "fetch failed": the real reason (DNS, TLS...) is in `cause`.
        const cause = error instanceof Error ? error.cause : undefined
        const reason = cause instanceof Error ? `${cause.message.trim()} (${cause.code ?? cause.name})` : ""
        console.warn(
            `\nCould not check ${url}: ${error instanceof Error ? error.message : error}` +
                (reason ? `\n  ${reason}` : "")
        )
    }
    return false
}

/** The registry is online and applies its rules. */
async function checkRegistry() {
    const local = await check(
        `${publicUrl}/tolokoban.deploy-check`,
        "404 in JSON from PHP (a missing tolokoban.* package is never looked up elsewhere)",
        (status, type) => status === 404 && type.includes("application/json")
    )
    const upstream = await check(
        `${publicUrl}/left-pad`,
        "302 redirect to the upstream registry (packages not named tolokoban.*)",
        (status, _type, location) => status === 302 && location.endsWith("/left-pad")
    )
    if (local && upstream) console.log("Check: the registry answers as expected.")
}

let sftp
let inMaintenance = false
try {
    sftp = await connect()
    const createdDirs = new Set()
    const upload = async (local, remote) => {
        console.log(`  ${remote}`)
        const target = `${remoteRoot}/${remote}`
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
    await checkRegistry()
} catch (error) {
    console.error(`\n${error instanceof Error ? error.message : error}`)
    if (inMaintenance) {
        console.error("\nThe site is still in maintenance mode: run `npm run deploy:www` again.")
    }
    process.exitCode = 1
} finally {
    await sftp?.end().catch(() => {})
}
