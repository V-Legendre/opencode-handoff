import { createKeyed, Plugin } from "@opencode/plugin/gui"
import { onCleanup } from "solid-js"
import { Handoff } from "./rpc"

/** Desktop does not load the TUI entrypoint. Listen on the desktop's own server. */
export default Plugin.define({
  setup(ctx) {
    const loading = new Map<string, { dismiss(): void }>()
    const dismiss = (sessionID: string) => {
      loading.get(sessionID)?.dismiss()
      loading.delete(sessionID)
    }
    const sourceTab = (sessionID: string) => ctx.tabs.list().find(
      (tab) => tab.session?.server.id === "sidecar" && tab.session.id === sessionID,
    )

    createKeyed(() => ctx.client, (client) => {
      const handoff = client.rpc(Handoff)
      const stopStatus = handoff.events.on("status", (event) => {
        const { sourceSessionID, state, message } = event.data as {
          sourceSessionID: string; state: "generating" | "failed" | "cancelled"; message?: string
        }
        dismiss(sourceSessionID)
        if (!sourceTab(sourceSessionID)) return
        if (state === "generating") {
          loading.set(sourceSessionID, ctx.toast.show({
            title: "Generating handoff", variant: "loading", persistent: true,
          }))
        } else {
          ctx.toast.show({
            title: state === "failed" ? "Handoff failed" : "Handoff cancelled",
            description: message,
            variant: state === "failed" ? "error" : "default",
          })
        }
      })
      const stopStarted = handoff.events.on("started", (event) => {
        const { sourceSessionID, sessionID } = event.data as { sourceSessionID: string; sessionID: string }
        dismiss(sourceSessionID)
        const tab = sourceTab(sourceSessionID)
        if (!tab) return
        ctx.tabs.open({ server: "sidecar", id: sessionID }, { focus: tab.active })
        ctx.toast.show({ title: "Handoff started", variant: "success" })
      })
      const stopDraft = handoff.events.on("draft", async (event) => {
        const draft = event.data as {
          draftID: string; sourceSessionID: string; text: string
          files: Array<{ path: string; description: string; mode: "attach" | "list" }>
        }
        if (!sourceTab(draft.sourceSessionID)?.active) return
        const options = { location: event.location }
        try {
          const claimed = await handoff.claim({ draftID: draft.draftID }, options) as { claimed: boolean }
          if (!claimed.claimed) return
          dismiss(draft.sourceSessionID)
          const accepted = await ctx.dialogs.confirm({
            title: "Review handoff",
            description: [
              draft.text,
              ...draft.files.map((file) => `${file.path} (${file.mode}): ${file.description}`),
            ].join("\n\n"),
            confirm: "Start session",
            cancel: "Cancel",
          })
          if (accepted) {
            await handoff.start({ draftID: draft.draftID, text: draft.text, files: draft.files }, options)
          } else {
            await handoff.cancel({ draftID: draft.draftID }, options)
          }
        } catch (error) {
          await handoff.cancel({ draftID: draft.draftID }, options).catch(() => {})
          dismiss(draft.sourceSessionID)
          ctx.toast.show({
            title: "Handoff failed", variant: "error",
            description: error instanceof Error ? error.message : String(error),
          })
        }
      })
      onCleanup(() => {
        stopStatus()
        stopStarted()
        stopDraft()
        for (const id of loading.keys()) dismiss(id)
      })
    })
  },
})
