import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// ws/lib reads WS_ROOT (and config.json in it) when it loads, so set both before importing.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-board-waiting-"))
process.env.WS_ROOT = root
fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ me: "Dana" }))

type Server = typeof import("@/lib/ws/server")
type Store = {
  createWorkstream: (id: string, f: object) => Promise<unknown>
  addItem: (id: string, text: string, o?: object) => Promise<{ id: string }>
  closeItem: (id: string, item: string) => Promise<unknown>
}
let server: Server
let store: Store

beforeAll(async () => {
  server = await import("@/lib/ws/server")
  store = (await import("@/ws/lib/store.mjs")) as unknown as Store
  await store.createWorkstream("site", { title: "Site", cwd: root })
  await store.addItem("site", "Approve the copy", { waiting: "user" })
  await store.addItem("site", "Send the files", { waiting: "Lee" })
  const dead = await store.addItem("site", "CLOSED-WAITING-ITEM", { waiting: "Dana" })
  await store.closeItem("site", dead.id)
})

afterAll(() => fs.rmSync(root, { recursive: true, force: true }))

describe("waitingData (the Waiting tab)", () => {
  it("lists open items by person, you first, with the day each was added", async () => {
    const d = await server.waitingData()
    expect(d.meSet).toBe(true)
    expect(d.groups.map((g) => [g.name, g.me, g.items.map((i) => i.text)])).toEqual([
      ["Dana", true, ["Approve the copy"]],
      ["Lee", false, ["Send the files"]],
    ])
    expect(d.groups[0].items[0].added).toMatch(/^\d{4}-\d\d-\d\d$/)
  })

  it("never lists a closed item, and the board counts only open ones as waiting on you", async () => {
    expect(JSON.stringify(await server.waitingData())).not.toContain("CLOSED-WAITING-ITEM")
    const b = await server.boardData()
    expect(b.counts.waitingOnMe).toBe(1)
    expect(b.workstreams[0].waitingOnMe).toBe(1)
  })
})
