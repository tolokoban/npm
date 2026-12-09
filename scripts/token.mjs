/**
 * Generate a new publication token and the hash to put in `www/config.php`.
 */
import { createHash, randomBytes } from "node:crypto"

const token = randomBytes(32).toString("hex")
const hash = createHash("sha256").update(token).digest("hex")

console.log(`Token (for your ~/.npmrc, keep it secret):\n  ${token}\n`)
console.log(`Hash (for www/config.php):\n  ${hash}`)
