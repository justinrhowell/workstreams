// A data folder reached through a link (~/.local/share/ws -> another disk): a change to it
// still counts as a change to sync. writeFileAtomic follows links to the real file, so the
// path it reports is the real one, not the one under $WS_ROOT.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await fs.realpath(await mkTmp("ws-linked-"))
await fs.mkdir(path.join(tmp, "elsewhere"))
await fs.symlink(path.join(tmp, "elsewhere"), path.join(tmp, "root"))
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")

test("a write through a linked data folder marks it changed", async () => {
  await store.createWorkstream("site", { title: "Site", cwd: path.join(tmp, "site"), prefix: "ST" })
  store.clearDirty()
  await store.addItem("site", "Check the footer links") // rewrites open.md in place
  assert.equal(store.isDirty(), true)
})

test("a write outside the data folder does not", async () => {
  await fs.writeFile(path.join(tmp, "outside.txt"), "x")
  store.clearDirty()
  await store.writeFileAtomic(path.join(tmp, "outside.txt"), "z")
  assert.equal(store.isDirty(), false)
})
