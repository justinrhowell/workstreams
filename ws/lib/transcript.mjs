// Reading a session's transcript from where the tool keeps it now.
//
// Transcripts are read as a stream, a line at a time: a long session's file can be larger
// than the longest string Node can hold (about 512 MB), and reading it whole failed.
// Codex compresses older sessions in place (<name>.jsonl becomes <name>.jsonl.zst) and
// later moves them to archived_sessions/, so the path recorded when a session ended may
// name a file that has since been renamed. Gemini sessions are small single documents and
// are still read whole (gemini.mjs).
import { createReadStream, promises as fs } from "node:fs"
import { spawn } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import path from "node:path"
import zlib from "node:zlib"
import { codexDir } from "./paths.mjs"

const CHUNK = 1 << 20
const isFile = (p) => fs.stat(p).then((st) => st.isFile(), () => false)

// The file a recorded transcript path stands for today, or null when it is gone.
export async function resolveTranscript(file) {
  if (!file) return null
  const names = file.endsWith(".zst") ? [file] : [file, `${file}.zst`]
  for (const f of names) if (await isFile(f)) return f
  const sessions = path.join(codexDir(), "sessions") + path.sep
  if (path.resolve(file).startsWith(sessions)) {
    for (const f of names) {
      const moved = path.join(codexDir(), "archived_sessions", path.basename(f))
      if (await isFile(moved)) return moved
    }
  }
  return null
}

// The bytes of a transcript, decompressed when it is a .zst. Node has zstd from 22.15;
// before that the `zstd` program does it, and without either the error says what is missing.
function byteStream(file, native) {
  if (!file.endsWith(".zst")) return { stream: createReadStream(file, { highWaterMark: CHUNK }), done: Promise.resolve() }
  if (native) {
    const src = createReadStream(file, { highWaterMark: CHUNK })
    const out = zlib.createZstdDecompress()
    src.on("error", (e) => out.destroy(e))
    // pipe() doesn't close its source when the destination fails (a damaged file) or is
    // closed early; this code opened the file, so it closes it.
    out.on("close", () => src.destroy())
    return { stream: src.pipe(out), done: Promise.resolve() }
  }
  const child = spawn("zstd", ["-dc", "--", file], { stdio: ["ignore", "pipe", "ignore"] })
  const done = new Promise((resolve, reject) => {
    child.on("error", (e) => reject(e.code === "ENOENT"
      ? new Error(`${file} is zstd-compressed: reading it needs Node 22.15 or later, or the zstd program on PATH`)
      : e))
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`zstd could not read ${file} (exit ${code})`))))
  })
  done.catch(() => {}) // reported where the stream is read, below
  return { stream: child.stdout, done }
}

// Lines of a transcript, in batches (one per chunk read), without ever holding the whole
// file. `file` is a path resolveTranscript returned. A read error is thrown, not swallowed.
// `nativeZstd` is for tests: false reads a .zst the way a Node without zstd does.
export async function* lineBatches(file, { nativeZstd = typeof zlib.createZstdDecompress === "function" } = {}) {
  const { stream, done } = byteStream(file, nativeZstd)
  const dec = new StringDecoder("utf8")
  // A line can run to many megabytes (a pasted image, a large tool result) and span hundreds
  // of chunks: its pieces are kept apart and joined once, when its end arrives.
  let pieces = []
  try {
    for await (const chunk of stream) {
      const text = dec.write(chunk)
      if (!text.includes("\n")) { pieces.push(text); continue }
      const parts = text.split("\n")
      if (pieces.length) { pieces.push(parts[0]); parts[0] = pieces.join(""); pieces = [] }
      const last = parts.pop()
      if (last) pieces.push(last)
      yield parts
    }
  } finally {
    stream.destroy()
  }
  await done
  const rest = pieces.join("") + dec.end()
  if (rest) yield [rest]
}
