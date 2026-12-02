import fs from "node:fs"
import os from "node:os"
import path from "node:path"

// ws/lib reads WS_ROOT when it loads, so point it at a temp folder before importing.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-board-sync-"))
process.env.WS_ROOT = root

const kick = jest.fn()
jest.mock("@/ws/lib/sync.mjs", () => ({ kick: (...a: unknown[]) => kick(...a) }))

type Helpers = typeof import("@/lib/ws/route-helpers")
type Store = { createWorkstream: (id: string, f: object) => Promise<unknown>; addItem: (id: string, text: string) => Promise<unknown>; getWorkstream: (id: string) => Promise<unknown>; clearDirty: () => void }
let helpers: Helpers
let store: Store

const post = (body: object) =>
  new Request("http://127.0.0.1:3311/api/ws/site", {
    method: "POST",
    headers: { host: "127.0.0.1:3311", "content-type": "application/json", origin: "http://127.0.0.1:3311" },
    body: JSON.stringify(body),
  })

beforeAll(async () => {
  helpers = await import("@/lib/ws/route-helpers")
  store = (await import("@/ws/lib/store.mjs")) as unknown as Store
  await store.createWorkstream("site", { title: "Site", cwd: root })
  store.clearDirty()
})

afterAll(() => fs.rmSync(root, { recursive: true, force: true }))
beforeEach(() => kick.mockClear())

describe("a change made on the board starts a sync", () => {
  it("starts one after a write that changed the data folder", async () => {
    const res = await helpers.writeJson(post({}), () => store.addItem("site", "Check the footer links"))
    expect(res.status).toBe(200)
    expect(kick).toHaveBeenCalledTimes(1)
    expect(kick).toHaveBeenCalledWith({ delayMs: 3000 })
  })

  it("starts none when nothing was written, or the write was refused", async () => {
    await helpers.writeJson(post({}), () => store.getWorkstream("site"))
    const refused = await helpers.writeJson(new Request("http://127.0.0.1:3311/api/ws/site", { method: "POST", headers: { host: "evil.example", "content-type": "application/json" } }), () => store.addItem("site", "never added"))
    expect(refused.status).toBe(403)
    expect(kick).not.toHaveBeenCalled()
  })

  it("still starts one when the action failed part-way after writing", async () => {
    const res = await helpers.writeJson(post({}), async () => { await store.addItem("site", "Added before the error"); throw new Error("later step failed") })
    expect(res.status).toBe(400)
    expect(kick).toHaveBeenCalledTimes(1)
  })
})
