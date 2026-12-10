import { afterEach, describe, expect, jest, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import type { CommandDefinition } from "@opencode/plugin/promise/command"
import type { Info as ToolInfo } from "@opencode/plugin/promise/tool"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import HandoffPlugin from "../index"
import { CLAIM_TIMEOUT_MS } from "../src/plugin"
import type { HandoffFile } from "../src/rpc"

type Handler = (input: unknown, context: unknown) => Promise<unknown>

const RPC_CONTEXT = {
  signal: new AbortController().signal,
  error: (type: string, message: string, data: unknown) => ({ type, message, data }),
}

async function setupPlugin(options: Record<string, unknown> = {}) {
  const commands: Record<string, CommandDefinition> = {}
  const tools: Record<string, ToolInfo> = {}
  const handlers: Record<string, Handler> = {}
  const drafts: Array<{ draftID: string; sourceSessionID: string; text: string; files: HandoffFile[]; attachFiles: boolean }> = []
  const started: unknown[] = []
  const statuses: unknown[] = []
  const prompts: Array<{ sessionID: string; text: string }> = []
  const ctx = {
    location: { directory: "/tmp/project" },
    options,
    model: {
      async list() {
        return { data: ["gpt-6.1-terra", "summary"].map((id) => ({
          providerID: "openai", id, enabled: true, variants: [{ id: "none" }],
        })) }
      },
    },
    rpc: {
      async register(definition: { id: string }, registered: Record<string, Handler>) {
        expect(definition.id).toBe("opencode-handoff")
        Object.assign(handlers, registered)
        return {
          events: {
            async emit(name: string, data: never) {
              if (name === "draft") drafts.push(data)
              else if (name === "started") started.push(data)
              else if (name === "status") statuses.push(data)
              else throw new Error(`unexpected event ${name}`)
            },
          },
        }
      },
    },
    command: {
      async transform(transform: (editor: { add(command: CommandDefinition): void }) => void) {
        transform({ add: (command) => { commands[command.name] = command } })
      },
    },
    tool: {
      async transform(transform: (editor: { add(tool: ToolInfo): void }) => void) {
        transform({ add: (tool) => { tools[tool.name] = tool } })
      },
    },
    session: {
      async get() {
        return { id: "sess_source" }
      },
      async create() {
        return { id: "sess_new" }
      },
      async prompt(input: never) {
        prompts.push(input)
      },
    },
  } as unknown as Plugin.Context

  await HandoffPlugin.setup(ctx)

  /** Run handoff_session until its draft has been announced. */
  async function handoff(files: HandoffFile[] = []) {
    const abort = new AbortController()
    let done = false
    const result = tools.handoff_session!.execute(
      { prompt: "Continue the work", files },
      { sessionID: "sess_source", agent: "plan", signal: abort.signal } as never
    )
    result.then(() => (done = true))
    while (drafts.length === 0) await Promise.resolve()
    return { result, draft: drafts.at(-1)!, abort, done: () => done }
  }

  return { ctx, commands, tools, handlers, prompts, drafts, started, statuses, handoff }
}

afterEach(() => {
  jest.useRealTimers()
})

describe("HandoffPlugin", () => {
  test("a resumed summary cannot create a continuation after losing its source mapping", async () => {
    const plugin = await setupPlugin({ review: false })
    plugin.ctx.session.get = async () => ({
      id: "temporary", model: { providerID: "openai", id: "summary" },
      metadata: { "opencode-handoff.summary": { sourceSessionID: "original" } },
    }) as never
    await expect(plugin.tools.handoff_session!.execute({ prompt: "Summary" }, {
      sessionID: "temporary", agent: "build", signal: new AbortController().signal,
    } as never)).rejects.toThrow("plugin reload or server restart")
    expect(plugin.prompts).toEqual([])
    expect(plugin.started).toEqual([])
  })

  test.each(["missing/model", "openai/summary#missing"])("reports unavailable summary selection %s before starting", async (summaryModel) => {
    const plugin = await setupPlugin({ summaryModel })
    await expect(plugin.commands.handoff!.execute({
      sessionID: "sess_source", delivery: "steer", prompt: { text: "Continue" },
    } as never)).rejects.toThrow("unavailable")
    expect(plugin.prompts).toEqual([])
  })

  test("preserves an asynchronous provider error before deleting the temporary session", async () => {
    const plugin = await setupPlugin({ summaryModel: "openai/summary" })
    const removed: string[] = []
    plugin.ctx.session.context = async ({ sessionID }) => sessionID === "sess_new"
      ? [{ type: "assistant", error: { type: "api", message: "Provider quota exceeded" } }] as never
      : []
    plugin.ctx.session.wait = async () => {}
    plugin.ctx.session.remove = async ({ sessionID }) => { removed.push(sessionID) }
    await expect(plugin.commands.handoff!.execute({
      sessionID: "sess_source", delivery: "steer", prompt: { text: "Continue" },
    } as never)).rejects.toThrow("Provider quota exceeded")
    expect(removed).toEqual(["sess_new"])
  })

  test("concurrent summaries keep separate source identities and continuation variants", async () => {
    const plugin = await setupPlugin({ summaryModel: "openai/summary#none", review: false })
    const creates: Array<{ id: string; input: unknown }> = []
    const waits = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>()
    plugin.ctx.session.get = async ({ sessionID }) => ({
      id: sessionID, agent: "plan",
      model: { providerID: "original", id: "model", variant: sessionID },
    }) as never
    plugin.ctx.session.context = async () => []
    plugin.ctx.session.create = async (input) => {
      const id = `sess_${creates.length}`
      creates.push({ id, input })
      return { id } as never
    }
    plugin.ctx.session.wait = async ({ sessionID }) => {
      const wait = Promise.withResolvers<void>()
      waits.set(sessionID, wait)
      await wait.promise
    }
    plugin.ctx.session.remove = async () => {}
    const commands = ["source_a", "source_b"].map((sessionID) => plugin.commands.handoff!.execute({
      sessionID, delivery: "steer", prompt: { text: sessionID },
    } as never))
    while (waits.size < 2) await Promise.resolve()
    // Complete in reverse order to expose any single shared "original model" state.
    for (const [temporary, source] of [["sess_1", "source_b"], ["sess_0", "source_a"]] as const) {
      await plugin.tools.handoff_session!.execute({ prompt: "Summary" }, {
        sessionID: temporary, agent: "plan", signal: new AbortController().signal,
      } as never)
      expect(creates.at(-1)!.input).toEqual({
        agent: "plan", model: { providerID: "original", id: "model", variant: source },
      })
      expect(plugin.prompts.at(-1)!.text).toContain(`session ${source}`)
      waits.get(temporary)!.resolve()
    }
    await Promise.all(commands)
  })

  test.each(["send", "cancel", "error", "admission error", "start error", "interrupt"])(
    "isolates the summary model and retains the original continuation model on %s",
    async (outcome) => {
      const plugin = await setupPlugin({ summaryModel: "openai/gpt-6.1-terra#none" })
      const original = { providerID: "anthropic", id: "original", variant: "high" }
      const source = { id: "sess_source", agent: "plan", model: original }
      const creates: unknown[] = []
      const removes: unknown[] = []
      const completion = Promise.withResolvers<void>()
      const waiting = Promise.withResolvers<void>()
      plugin.ctx.session.get = async () => source as never
      plugin.ctx.session.context = async () => [{ type: "user", text: "Preserve the architecture decision" }] as never
      plugin.ctx.session.create = async (input) => {
        creates.push(input)
        return { id: creates.length === 1 ? "sess_summary" : "sess_new" } as never
      }
      plugin.ctx.session.wait = async () => {
        waiting.resolve()
        await completion.promise
      }
      plugin.ctx.session.remove = async (input) => { removes.push(input) }
      if (outcome === "admission error") {
        plugin.ctx.session.prompt = async () => { throw new Error("admission failed") }
      }
      const command = plugin.commands.handoff!.execute({
        sessionID: "sess_source",
        delivery: "queue",
        prompt: { text: "Continue", files: [{ uri: "file:///spec.md" }] },
      } as never)
      // Attach rejection handling before deliberately failing generation.
      const result = command.then(() => undefined, (error: Error) => error.message)
      if (outcome === "admission error") {
        expect(await result).toBe("admission failed")
      } else {
        await waiting.promise
        expect(removes).toEqual([])
        expect(plugin.prompts[0]).toMatchObject({
          sessionID: "sess_summary", delivery: "queue", files: [{ uri: "file:///spec.md" }],
        })
        expect(plugin.prompts[0]!.text).toContain("Preserve the architecture decision")
        expect(plugin.prompts[0]).not.toHaveProperty("model")
        if (outcome === "error") completion.reject(new Error("generation failed"))
        else if (outcome === "interrupt") completion.resolve()
        else {
          const tool = plugin.tools.handoff_session!.execute(
            { prompt: "Summary", files: [] },
            { sessionID: "sess_summary", agent: "plan", signal: new AbortController().signal } as never,
          )
          const toolResult = tool.catch((error: Error) => error.message)
          while (!plugin.drafts.length) await Promise.resolve()
          const draft = plugin.drafts[0]!
          expect(draft.sourceSessionID).toBe("sess_source")
          await plugin.handlers.claim!({ draftID: draft.draftID }, RPC_CONTEXT)
          expect(removes).toEqual([])
          // A later source selection must not leak into this continuation.
          source.model = { providerID: "other", id: "changed", variant: "low" }
          if (outcome === "cancel") {
            await plugin.handlers.cancel!({ draftID: draft.draftID }, RPC_CONTEXT)
          } else if (outcome === "start error") {
            plugin.ctx.session.prompt = async () => { throw new Error("continuation admission failed") }
            await expect(plugin.handlers.start!({
              draftID: draft.draftID, text: "Edited", files: [],
            }, RPC_CONTEXT)).rejects.toThrow("continuation admission failed")
          } else {
            await plugin.handlers.start!({ draftID: draft.draftID, text: "Edited", files: [] }, RPC_CONTEXT)
            expect(creates[1]).toEqual({ agent: "plan", model: original })
            expect(plugin.prompts[1]!.text).toContain("session sess_source")
          }
          await toolResult
          expect(removes).toEqual([])
          completion.resolve()
        }
        const error = await result
        if (outcome === "error") expect(error).toBe("generation failed")
        else if (outcome === "interrupt") expect(error).toContain("without producing a draft")
        else if (outcome === "start error") expect(error).toContain("continuation admission failed")
        else expect(error).toBeUndefined()
      }
      expect(creates[0]).toMatchObject({
        model: { providerID: "openai", id: "gpt-6.1-terra", variant: "none" },
      })
      expect(creates).toHaveLength(outcome === "send" || outcome === "start error" ? 2 : 1)
      expect(removes).toEqual([{ sessionID: "sess_summary" }])
    },
  )

  test("registers the handoff command and tools", async () => {
    const { commands, tools } = await setupPlugin()

    expect(HandoffPlugin.id).toBe("opencode-handoff")
    expect(Object.keys(commands)).toEqual(["handoff"])
    expect(Object.keys(tools).sort()).toEqual(["handoff_session", "read_session"])
  })

  test("/handoff submits the template with the user's goal and attachments", async () => {
    const { commands, prompts } = await setupPlugin()
    const files = [{ uri: "file:///tmp/project/spec.md" }]

    await commands.handoff!.execute({
      sessionID: "sess_source",
      delivery: "queue",
      prompt: { text: "keep $& and $' literal", files },
    } as never)

    expect(prompts).toHaveLength(1)
    const prompt = prompts[0] as unknown as { sessionID: string; delivery: string; text: string; files: unknown }
    expect(prompt.sessionID).toBe("sess_source")
    expect(prompt.delivery).toBe("queue")
    expect(prompt.files).toEqual(files)
    expect(prompt.text).toContain("USER: keep $& and $' literal\n")
    expect(prompt.text).not.toContain("$ARGUMENTS")
  })

  test("a claimed draft waits for the user, then reports the session they sent", async () => {
    jest.useFakeTimers()
    const { handlers, prompts, handoff } = await setupPlugin()
    const { result, draft, done } = await handoff()

    expect(draft.sourceSessionID).toBe("sess_source")
    expect(draft.text).toContain("Continue the work")
    expect(await handlers.claim!({ draftID: draft.draftID }, RPC_CONTEXT)).toEqual({ claimed: true })
    expect(await handlers.claim!({ draftID: draft.draftID }, RPC_CONTEXT)).toEqual({ claimed: false })

    // A slow review must not fall back to starting the session without the user.
    jest.advanceTimersByTime(CLAIM_TIMEOUT_MS * 10)
    await Promise.resolve()
    expect(done()).toBe(false)
    expect(prompts).toEqual([])

    expect(await handlers.start!({ draftID: draft.draftID, text: "Edited handoff", files: [] }, RPC_CONTEXT)).toEqual({
      sessionID: "sess_new",
    })
    expect(prompts).toEqual([{
      sessionID: "sess_new",
      text: "Continuing work from session sess_source. When you lack specific information you can use read_session to get it.\n\nEdited handoff",
      files: [],
    } as never])
    expect((await result).content).toBe("Started handoff session sess_new with 0 attached and 0 list-only file(s).")
    expect(await handlers.start!({ draftID: draft.draftID, text: "again" }, RPC_CONTEXT)).toMatchObject({
      type: "not_found",
    })
  })

  test("a cancelled draft never starts and the tool reports the cancel", async () => {
    const { handlers, prompts, handoff } = await setupPlugin()
    const { result, draft } = await handoff()

    await handlers.claim!({ draftID: draft.draftID }, RPC_CONTEXT)
    await handlers.cancel!({ draftID: draft.draftID }, RPC_CONTEXT)

    expect((await result).content).toBe("The user cancelled the handoff.")

    expect(await handlers.start!({ draftID: draft.draftID, text: "Edited" }, RPC_CONTEXT)).toMatchObject({
      type: "not_found",
    })
    expect(prompts).toEqual([])
  })

  test("cancelling an unclaimed draft clears the automatic-start timer", async () => {
    jest.useFakeTimers()
    const { handlers, prompts, handoff } = await setupPlugin()
    const { result, draft } = await handoff()
    await handlers.cancel!({ draftID: draft.draftID }, RPC_CONTEXT)
    await result
    jest.advanceTimersByTime(CLAIM_TIMEOUT_MS * 2)
    await Promise.resolve()
    expect(prompts).toEqual([])
  })

  test("interrupting the source session stops waiting on the review", async () => {
    const { handlers, prompts, handoff } = await setupPlugin()
    const { result, draft, abort } = await handoff()

    await handlers.claim!({ draftID: draft.draftID }, RPC_CONTEXT)
    abort.abort()

    expect((await result).content).toBe("The user cancelled the handoff.")
    expect(await handlers.start!({ draftID: draft.draftID, text: "Edited" }, RPC_CONTEXT)).toMatchObject({
      type: "not_found",
    })
    expect(prompts).toEqual([])
  })

  test("with review off, starts the session right away and tells the TUI", async () => {
    const { tools, prompts, drafts, started } = await setupPlugin({ review: false })

    const result = await tools.handoff_session!.execute(
      { prompt: "Continue the work" },
      { sessionID: "sess_source", agent: "plan", signal: new AbortController().signal } as never
    )

    expect(result.content).toBe("Started handoff session sess_new with 0 attached and 0 list-only file(s).")
    expect(drafts).toEqual([])
    expect(prompts).toHaveLength(1)
    expect(started).toEqual([{ sessionID: "sess_new", sourceSessionID: "sess_source" }])
  })

  test("starts the handoff without review when no TUI claims the draft", async () => {
    jest.useFakeTimers()
    const { handlers, prompts, started, handoff } = await setupPlugin()
    const { result, draft } = await handoff()

    jest.advanceTimersByTime(CLAIM_TIMEOUT_MS)

    expect((await result).content).toBe("Started handoff session sess_new with 0 attached and 0 list-only file(s).")
    expect(prompts).toEqual([{
      sessionID: "sess_new",
      text: "Continuing work from session sess_source. When you lack specific information you can use read_session to get it.\n\nContinue the work",
      files: [],
    } as never])
    expect(started).toEqual([{ sessionID: "sess_new", sourceSessionID: "sess_source" }])
    expect(await handlers.claim!({ draftID: draft.draftID }, RPC_CONTEXT)).toEqual({ claimed: false })
  })

  test.each(["reviewed", "timeout", "disabled"])("enforces the attachment opt-out when review is %s", async (review) => {
    const directory = await mkdtemp(join(tmpdir(), "handoff-opt-out-"))
    try {
      const path = join(directory, "working.txt")
      await writeFile(path, "important context")
      const files: HandoffFile[] = [{ path, description: "working file", mode: "attach" }]
      const plugin = await setupPlugin({ attachFiles: false, review: review !== "disabled" })
      let result
      if (review === "disabled") {
        result = await plugin.tools.handoff_session!.execute({ prompt: "Continue", files }, {
          sessionID: "sess_source", agent: "plan", signal: new AbortController().signal,
        } as never)
      } else {
        if (review === "timeout") jest.useFakeTimers()
        const pending = await plugin.handoff(files)
        expect(pending.draft).toMatchObject({ attachFiles: false, files: [{ path, description: "working file", mode: "list" }] })
        const edit = { draftID: pending.draft.draftID, text: "Edited summary", files }
        expect(await plugin.handlers.preview!(edit, RPC_CONTEXT)).toMatchObject({ type: "not_found" })
        if (review === "reviewed") {
          await plugin.handlers.claim!({ draftID: pending.draft.draftID }, RPC_CONTEXT)
          expect(await plugin.handlers.preview!(edit, RPC_CONTEXT)).toMatchObject({
            attachmentTokens: 0, files: [{ mode: "list", attachment: null }],
          })
          expect(await plugin.handlers.start!(edit, RPC_CONTEXT)).toEqual({ sessionID: "sess_new" })
          expect(await plugin.handlers.preview!(edit, RPC_CONTEXT)).toMatchObject({ type: "not_found" })
        } else {
          jest.advanceTimersByTime(CLAIM_TIMEOUT_MS)
        }
        result = await pending.result
      }
      expect(result.content).toBe("Started handoff session sess_new with 0 attached and 1 list-only file(s).")
      expect(plugin.prompts.at(-1)).toMatchObject({ sessionID: "sess_new", files: [] })
      expect(plugin.prompts.at(-1)?.text).toContain("working.txt` (list only): working file")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
