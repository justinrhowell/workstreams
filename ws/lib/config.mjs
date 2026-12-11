// $WS_ROOT/config.json, validated. Bad values are dropped (with a message) rather than
// passed on, and nothing here ever throws: hooks read config too and must not fail.
import { promises as fs } from "node:fs"
import path from "node:path"
import { ROOT } from "./store.mjs"

export const CONFIG_FILE = path.join(ROOT, "config.json")

function isHttpUrl(v) {
  if (typeof v !== "string" || /\s/.test(v)) return false
  try {
    const u = new URL(v)
    return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname
  } catch { return false }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// After this many days a draft's suggestions lapse and an unassigned session leaves the inbox.
export const EXPIRE_DAYS = 14

export function validateConfig(raw) {
  const problems = []
  const out = { llm: {}, board: {}, expireDays: EXPIRE_DAYS }
  if (raw === undefined) return { ...out, problems }
  if (!isObj(raw)) return { ...out, problems: ["config.json must be a JSON object; ignoring it"] }

  if (raw.llm !== undefined) {
    if (!isObj(raw.llm)) problems.push("llm must be an object")
    else {
      const l = raw.llm
      if (l.url !== undefined) {
        if (isHttpUrl(l.url)) out.llm.url = l.url
        else problems.push("llm.url must be an http(s) URL")
      }
      if (l.model !== undefined) {
        if (typeof l.model === "string" && l.model.trim()) out.llm.model = l.model.trim()
        else problems.push("llm.model must be a non-empty string")
      }
      if (l.apiKeyEnv !== undefined) {
        if (typeof l.apiKeyEnv === "string" && ENV_NAME.test(l.apiKeyEnv)) out.llm.apiKeyEnv = l.apiKeyEnv
        else problems.push("llm.apiKeyEnv must be an environment variable name (the key itself never goes in config.json)")
      }
      if (l.timeoutMs !== undefined) {
        if (Number.isInteger(l.timeoutMs) && l.timeoutMs >= 1000 && l.timeoutMs <= 30 * 60_000) out.llm.timeoutMs = l.timeoutMs
        else problems.push("llm.timeoutMs must be an integer between 1000 and 1800000")
      }
      if (l.extraBody !== undefined) {
        if (!isObj(l.extraBody)) problems.push("llm.extraBody must be an object")
        else {
          const { model, messages, ...rest } = l.extraBody
          if (model !== undefined || messages !== undefined) problems.push("llm.extraBody can't set model or messages; ignoring those keys")
          out.llm.extraBody = rest
        }
      }
    }
  }

  if (raw.board !== undefined) {
    if (!isObj(raw.board)) problems.push("board must be an object")
    else {
      const b = raw.board
      if (b.port !== undefined) {
        // A number, or a string of digits; never true, [3311] or "3e3".
        const n = typeof b.port === "number" ? b.port : typeof b.port === "string" && /^\d+$/.test(b.port) ? Number(b.port) : NaN
        if (Number.isInteger(n) && n >= 1 && n <= 65535) out.board.port = n
        else problems.push("board.port must be an integer between 1 and 65535")
      }
      if (b.label !== undefined) {
        if (typeof b.label === "string" && LABEL.test(b.label)) out.board.label = b.label
        else problems.push("board.label may only contain letters, digits, '.', '_' and '-'")
      }
    }
  }
  // sync and paths are read by the store itself (store.LOCAL); here they are only checked,
  // so a typo is reported instead of silently leaving sync off.
  if (raw.sync !== undefined) {
    if (!isObj(raw.sync)) problems.push("sync must be an object")
    else {
      const s = raw.sync
      if (s.remote !== undefined && (typeof s.remote !== "string" || !s.remote.trim())) problems.push("sync.remote must be a git URL or path")
      if (s.machine !== undefined && !(typeof s.machine === "string" && LABEL.test(s.machine))) problems.push("sync.machine may only contain letters, digits, '.', '_' and '-'")
      if (s.auto !== undefined && typeof s.auto !== "boolean") problems.push("sync.auto must be true or false")
      if (s.shares !== undefined) {
        if (!Array.isArray(s.shares)) problems.push("sync.shares must be a list")
        else s.shares.forEach((sh, i) => {
          if (!isObj(sh) || !LABEL.test(sh.name || "")) problems.push(`sync.shares[${i}].name may only contain letters, digits, '.', '_' and '-'`)
          else if (!Array.isArray(sh.match) || !sh.match.length || !sh.match.every((m) => typeof m === "string" && /^[a-z0-9*][a-z0-9*-]*$/.test(m))) problems.push(`sync.shares[${i}].match must list workstream ids or patterns like "clinic-*"`)
          else if (sh.remote !== undefined && typeof sh.remote !== "string") problems.push(`sync.shares[${i}].remote must be a git URL or path`)
        })
      }
      for (const k of Object.keys(s)) if (!["remote", "machine", "auto", "shares"].includes(k)) problems.push(`sync.${k} isn't a setting; ignoring it`)
    }
  }
  // Read by the store (store.LOCAL.me); checked here so a wrong shape is reported.
  if (raw.me !== undefined) {
    const names = Array.isArray(raw.me) ? raw.me : [raw.me]
    if (!names.length || !names.every((n) => typeof n === "string" && n.trim() && n.length <= 60 && !/[\r\n@]/.test(n))) problems.push('me must be your name as it appears in "waiting on", or a list of names (no "@")')
  }
  if (raw.expireDays !== undefined) {
    if (Number.isInteger(raw.expireDays) && raw.expireDays >= 0 && raw.expireDays <= 3650) out.expireDays = raw.expireDays
    else problems.push("expireDays must be a whole number of days (0: never)")
  }
  if (raw.paths !== undefined && (!isObj(raw.paths) || !Object.values(raw.paths).every((v) => typeof v === "string" && v))) problems.push("paths must map a stored path to this machine's path, both strings")
  return { ...out, problems }
}

export async function loadConfig(file = CONFIG_FILE) {
  let text
  try { text = await fs.readFile(/* turbopackIgnore: true */ file, "utf-8") } catch (e) {
    if (e.code === "ENOENT") return validateConfig(undefined)
    return { ...validateConfig(undefined), problems: [`can't read ${file}: ${e.code || e.message}`] }
  }
  let raw
  try { raw = JSON.parse(text) } catch {
    return { ...validateConfig(undefined), problems: ["config.json is not valid JSON; using defaults"] }
  }
  return validateConfig(raw)
}
