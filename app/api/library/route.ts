import { libraryAction, libraryCompare, libraryData, libraryDetail, libraryPrompt, libraryRun } from "@/lib/ws/server"
import { readJson, writeJson } from "@/lib/ws/route-helpers"

export const dynamic = "force-dynamic"
// ?name=x reads one prompt with its text; ?detail=x its versions, runs and ratings; ?run=id one test
// run; ?a=&b= compares two versions or runs; otherwise the list (?q= searches, ?tag= filters).
export const GET = (req: Request) => {
  const u = new URL(req.url)
  const q = (k: string) => u.searchParams.get(k)
  return readJson<unknown>(req, () => {
    if (q("name")) return libraryPrompt(q("name")!)
    if (q("detail")) return libraryDetail(q("detail")!)
    if (q("run")) return libraryRun(q("run")!)
    if (q("a") && q("b")) return libraryCompare(q("a")!, q("b")!)
    return libraryData(q("q") || "", q("tag") || "", q("archived") === "1")
  })
}
export const POST = (req: Request) => writeJson(req, libraryAction)
