/**
 * End-to-end check of the server half against a real opencode server.
 *
 *   cd testing && ./run-opencode.sh .. serve --port 4599 &   # then:
 *   bun testing/server-smoke.ts [http://127.0.0.1:4599] [provider/model] [question] [--busy]
 *
 * Asks a session to remember a word, sends "/btw" asking for it, and checks
 * that the answer arrives on a fork's metadata, the fork is deleted, and the
 * session's history is unchanged. With --busy the question is asked while the
 * session is in the middle of a long reply, which must carry on undisturbed.
 */
export {}

const base = process.argv[2] ?? "http://127.0.0.1:4599"
const [providerID, modelID] = (process.argv[3] ?? "opencode/big-pickle").split(/\/(.*)/s) as [string, string]

async function call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const response = await fetch(base + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, data: (text ? JSON.parse(text) : undefined) as T }
}

const events: { type: string; properties: any }[] = []
const stream = await fetch(base + "/event")
void (async () => {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const chunk of stream.body!) {
    buffer += decoder.decode(chunk, { stream: true })
    for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
      const line = buffer.slice(0, end).replace(/^data: /, "")
      buffer = buffer.slice(end + 2)
      try {
        events.push(JSON.parse(line))
      } catch {}
    }
  }
})()

const session = (await call<{ id: string }>("POST", "/session", {})).data
console.log("session", session.id)
const first = await call<any>("POST", `/session/${session.id}/message`, {
  model: { providerID, modelID },
  parts: [{ type: "text", text: "Remember this word: kumquat. Reply with just OK." }],
})
console.log("first reply", first.status, first.data?.parts?.filter((p: any) => p.type === "text").map((p: any) => p.text))

const busy = process.argv.includes("--busy")
if (busy) {
  const sent = events.length
  await call("POST", `/session/${session.id}/prompt_async`, {
    model: { providerID, modelID },
    parts: [{ type: "text", text: "Write the numbers from 1 to 400 in words, one per line. No commentary." }],
  })
  // Wait until the reply is streaming.
  while (events.slice(sent).filter((e) => e.type === "message.part.delta" && e.properties.sessionID === session.id).length < 20)
    await Bun.sleep(50)
}
const before = (await call<any[]>("GET", `/session/${session.id}/message`)).data
const mark = events.length
const started = Date.now()
const command = await call<any>("POST", `/session/${session.id}/command`, {
  command: "btw",
  arguments: process.argv[4]?.replace(/^--busy$/, "") || "What word did I ask you to remember? Then read the file package.json and tell me its name.",
})
console.log("command status", command.status, JSON.stringify(command.data).slice(0, 300))

let done: any
while (!done && Date.now() - started < 120_000) {
  await Bun.sleep(200)
  done = events
    .slice(mark)
    .find((e) => e.type === "session.updated" && ["done", "error"].includes(e.properties?.info?.metadata?.btw?.status))
}
await Bun.sleep(1500)
const seen = events.slice(mark)
console.log("btw state", done?.properties.info.metadata.btw, `${Date.now() - started}ms`)
console.log("event types", [...new Set(seen.map((e) => e.type))].join(" "))
console.log("tool parts", seen.filter((e) => e.type === "message.part.updated" && e.properties.part.type === "tool").map((e) => [e.properties.part.tool, e.properties.part.state.status, e.properties.part.state.error]))
console.log("errors", seen.filter((e) => e.type === "session.error").map((e) => e.properties))
const usage = seen.filter((e) => e.type === "message.updated" && e.properties.info.role === "assistant" && e.properties.info.time?.completed).map((e) => e.properties.info.tokens)
console.log("tokens", JSON.stringify(usage))
const forkID = done?.properties.info.id
const idleBeforeAnswer = seen
  .slice(0, seen.indexOf(done))
  .some((e) => e.type === "session.idle" && e.properties.sessionID === session.id)
if (busy) {
  const waitFrom = Date.now()
  while (!events.slice(mark).some((e) => e.type === "session.idle" && e.properties.sessionID === session.id)) {
    if (Date.now() - waitFrom > 180_000) break
    await Bun.sleep(200)
  }
}
const after = (await call<any[]>("GET", `/session/${session.id}/message`)).data
const last = after.at(-1)
const sessions = (await call<any[]>("GET", "/session")).data
const ok = {
  answered: done?.properties.info.metadata.btw.status === "done",
  historyUnchanged: busy
    ? after.length === before.length &&
      !JSON.stringify(after).includes("side question") &&
      !!last.info.time?.completed &&
      !last.info.error
    : JSON.stringify(before) === JSON.stringify(after),
  ...(busy && {
    answeredWhileBusy: !idleBeforeAnswer,
    replyCarriedOn: /four hundred/i.test(last.parts.filter((p: any) => p.type === "text").map((p: any) => p.text).join("")),
  }),
  forkDeleted: !!forkID && !sessions.some((s) => s.id === forkID),
}
console.log(ok)
process.exit(Object.values(ok).every(Boolean) ? 0 : 1)
