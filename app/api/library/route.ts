import { libraryAction, libraryData, libraryPrompt } from "@/lib/ws/server"
import { readJson, writeJson } from "@/lib/ws/route-helpers"

export const dynamic = "force-dynamic"
// ?name=x reads one prompt with its text; otherwise the list (?q= searches, ?tag= filters).
export const GET = (req: Request) => {
  const u = new URL(req.url)
  const name = u.searchParams.get("name")
  return readJson<unknown>(req, () => (name ? libraryPrompt(name) : libraryData(u.searchParams.get("q") || "", u.searchParams.get("tag") || "", u.searchParams.get("archived") === "1")))
}
export const POST = (req: Request) => writeJson(req, libraryAction)
