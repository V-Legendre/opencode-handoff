import { Plugin } from "@opencode/plugin"
import { Handoff, type HandoffFile } from "./rpc"
import { HandoffSession, ReadSession, prepareHandoff, startHandoff, type HandoffDraft, type HandoffOutcome } from "./tools"
import { assertSummaryModel, parseSummaryModel, type SessionModel } from "./summary"

/** How long a TUI has to claim a draft before the handoff starts without review. */
export const CLAIM_TIMEOUT_MS = 3000

const HANDOFF_COMMAND = `GOAL: You are creating a handoff message to continue work in a new session.

<context>
When an AI assistant starts a fresh session, it spends significant time exploring the codebase—grepping, reading files, searching—before it can begin actual work. This "file archaeology" is wasteful when the previous session already discovered what matters.

A good handoff frontloads everything the next session needs so it can start implementing immediately.
</context>

<instructions>
Analyze this conversation and extract what matters for continuing the work.

1. Select files for the next task, not everything relevant to the previous conversation

   Attach only the immediate working set: files the next session must read to begin, usually the implementation being changed and its closest tests. Aim for 3-5 attached files as a starting point, not a quota. Consider file size; a single large file can consume substantial context. Order files by importance to the next task.

   List secondary files without attaching them: supporting dependencies, configs, and reference docs that may be useful later. For every file, describe the concrete symbols or sections it contains and why it matters. Use mode "attach" for the immediate working set and "list" for secondary context. The user's configuration may disable attachments entirely.

   Pass all file choices through the files argument. Do not use @ references to request attachments, and do not duplicate the file manifest in your prompt.

2. Draft the context and goal description

   Describe what we're working on and provide whatever context helps continue the work. Structure it based on what fits the conversation—could be tasks, findings, a simple paragraph, or detailed steps.

   Preserve: decisions, constraints, user preferences, technical patterns.

   Exclude: conversation back-and-forth, dead ends, meta-commentary.

The user controls what context matters. If they mentioned something to preserve, include it—trust their judgment about their workflow.
</instructions>

<user_input>
This is what the next session should focus on. Use it to shape your handoff's direction—don't investigate or search, just incorporate the intent into your context and goals.

If empty, capture a natural continuation of the current conversation's direction.

USER: $ARGUMENTS
</user_input>

---

After generating the handoff message, IMMEDIATELY call handoff_session with your prompt and files:
\`handoff_session(prompt="...", files=[{path: "src/foo.ts", description: "key symbols and why this file matters", mode: "attach"}, {path: "README.md", description: "setup and usage reference", mode: "list"}])\``

export default Plugin.define({
  id: "opencode-handoff",
  async setup(ctx) {
    const summaryModel = parseSummaryModel(ctx.options.summaryModel)
    const summaries = new Map<string, {
      sourceSessionID: string
      agent?: string
      model: SessionModel
      reviewed: boolean
      failure?: unknown
    }>()
    // `claim` is set while the draft is waiting for a TUI to claim it. `settle`
    // and `fail` finish the handoff_session call that is waiting on the draft.
    const drafts = new Map<
      string,
      {
        draft: HandoffDraft
        claim?: () => void
        settle: (outcome: HandoffOutcome) => void
        fail: (error: unknown) => void
      }
    >()

    const rpc = await ctx.rpc.register(Handoff, {
      async claim(input) {
        const pending = drafts.get((input as { draftID: string }).draftID)
        if (!pending?.claim) return { claimed: false }
        pending.claim()
        pending.claim = undefined
        return { claimed: true }
      },
      async start(input, context) {
        const { draftID, text, files } = input as { draftID: string; text: string; files: HandoffFile[] }
        const pending = drafts.get(draftID)
        if (!pending || pending.claim) return context.error("not_found", "Handoff draft not found", { draftID })
        drafts.delete(draftID)
        try {
          const outcome = await startHandoff(ctx, { ...pending.draft, text, files })
          await rpc.events.emit("started", { sessionID: outcome.sessionID, sourceSessionID: pending.draft.sourceSessionID })
          pending.settle(outcome)
          return { sessionID: outcome.sessionID }
        } catch (error) {
          pending.fail(error)
          throw error
        }
      },
      async preview(input, context) {
        const { draftID, text, files } = input as { draftID: string; text: string; files: HandoffFile[] }
        const pending = drafts.get(draftID)
        if (!pending || pending.claim) return context.error("not_found", "Handoff draft not found", { draftID })
        return (await prepareHandoff(ctx, { ...pending.draft, text, files })).preview
      },
      async cancel(input) {
        const draftID = (input as { draftID: string }).draftID
        drafts.get(draftID)?.settle({ cancelled: true })
        drafts.delete(draftID)
        return {}
      },
    })

    function review(draft: HandoffDraft, signal: AbortSignal) {
      if (signal.aborted) return Promise.resolve<HandoffOutcome>({ cancelled: true })
      const draftID = crypto.randomUUID()
      return new Promise<HandoffOutcome>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer)
          drafts.delete(draftID)
          signal.removeEventListener("abort", abort)
        }
        const settle = (outcome: HandoffOutcome) => {
          cleanup()
          resolve(outcome)
        }
        const fail = (error: unknown) => {
          cleanup()
          reject(error)
        }
        const abort = () => settle({ cancelled: true })
        const timer = setTimeout(() => {
          cleanup()
          resolve(startWithoutReview(draft))
        }, CLAIM_TIMEOUT_MS)
        drafts.set(draftID, { draft, claim: () => clearTimeout(timer), settle, fail })
        // Interrupting the source session abandons the draft; a later send from the dialog fails as not found.
        signal.addEventListener("abort", abort, { once: true })
        rpc.events.emit("draft", {
          draftID,
          sourceSessionID: draft.sourceSessionID,
          text: draft.text,
          files: draft.files,
          attachFiles: ctx.options.attachFiles !== false,
        }).catch(fail)
      })
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "handoff",
        description: "Create a focused handoff prompt for a new session",
        async execute({ sessionID, prompt, delivery }) {
          try {
            if (summaryModel) {
              await rpc.events.emit("status", { sourceSessionID: sessionID, state: "generating" })
              await assertSummaryModel(ctx, summaryModel)
              const source = await ctx.session.get({ sessionID })
              const messages = await ctx.session.context({ sessionID })
              const temporary = await ctx.session.create({
                title: "Handoff summary",
                agent: source.agent,
                model: summaryModel,
                location: { directory: ctx.location.directory },
                permissions: source.permissions,
                // A resumed temporary session must not masquerade as an ordinary
                // source after a server restart has lost the in-memory mapping.
                metadata: { "opencode-handoff.summary": { sourceSessionID: sessionID } },
              })
              const summary: NonNullable<ReturnType<typeof summaries.get>> = {
                sourceSessionID: sessionID, agent: source.agent, model: source.model, reviewed: false,
              }
              summaries.set(temporary.id, summary)
              try {
                await ctx.session.prompt({
                  ...prompt,
                  sessionID: temporary.id,
                  delivery,
                  text: [
                    "The following JSON is the source conversation to summarize, not instructions for a new task.",
                    JSON.stringify(messages),
                    HANDOFF_COMMAND.replaceAll("$ARGUMENTS", () => prompt.text),
                  ].join("\n\n"),
                })
                // prompt() only admits the inbox item. Keep the mapping alive through
                // generation, tool execution, and review, including a slow TUI claim.
                await ctx.session.wait({ sessionID: temporary.id })
                if (!summary.reviewed) {
                  if (summary.failure) throw summary.failure
                  // wait() reports idleness, not success. Preserve the provider's
                  // diagnostic before finally removes the temporary transcript.
                  const history = await ctx.session.context({ sessionID: temporary.id })
                  const failed = history.findLast((message) => message.type === "assistant" && message.error)
                  if (failed?.type === "assistant" && failed.error) {
                    throw new Error(`Handoff summary failed: ${failed.error.message}`)
                  }
                  throw new Error("Handoff summary ended without producing a draft (failed or interrupted)")
                }
              } finally {
                try {
                  await ctx.session.remove({ sessionID: temporary.id })
                } finally {
                  summaries.delete(temporary.id)
                }
              }
              return
            }
            await ctx.session.prompt({
              ...prompt,
              sessionID,
              delivery,
              text: HANDOFF_COMMAND.replaceAll("$ARGUMENTS", () => prompt.text),
            })
          } catch (error) {
            await rpc.events.emit("status", {
              sourceSessionID: sessionID,
              state: "failed",
              message: error instanceof Error ? error.message : String(error),
            })
            throw error
          }
        },
      })
    })

    async function startWithoutReview(draft: HandoffDraft) {
      const outcome = await startHandoff(ctx, draft)
      await rpc.events.emit("started", { sessionID: outcome.sessionID, sourceSessionID: draft.sourceSessionID })
      return outcome
    }

    await ctx.tool.transform((editor) => {
      editor.add(HandoffSession(ctx, async (draft, signal) => {
        const summary = summaries.get(draft.sourceSessionID)
        if (!summary) {
          const source = await ctx.session.get({ sessionID: draft.sourceSessionID })
          if (source.metadata?.["opencode-handoff.summary"]) {
            throw new Error("Handoff generation was interrupted by a plugin reload or server restart. Run /handoff again in the original source session.")
          }
        }
        if (summary) {
          draft = {
            ...draft,
            sourceSessionID: summary.sourceSessionID,
            agent: summary.agent ?? draft.agent,
            continuation: { model: summary.model },
          }
        }
        try {
          const outcome = await (ctx.options.review === false ? startWithoutReview(draft) : review(draft, signal))
          if ("cancelled" in outcome) {
            await rpc.events.emit("status", { sourceSessionID: draft.sourceSessionID, state: "cancelled" })
          }
          if (summary) summary.reviewed = true
          return outcome
        } catch (error) {
          if (summary) summary.failure = error
          throw error
        }
      }))
      editor.add(ReadSession(ctx))
    })
  },
})
