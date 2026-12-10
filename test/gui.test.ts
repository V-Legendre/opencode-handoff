import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import Gui from "../src/gui"

function setup(accepted = true, server = "sidecar") {
  const listeners: Record<string, (event: unknown) => Promise<void> | void> = {}
  const calls: unknown[] = []
  let dispose = () => {}
  createRoot((cleanup) => {
    dispose = cleanup
    Gui.setup!({
      client: {
        rpc: () => ({
          events: { on: (name: string, handler: typeof listeners[string]) => {
            listeners[name] = handler
            return () => { delete listeners[name] }
          } },
          claim: async () => ({ claimed: true }),
          start: async (input: unknown) => { calls.push({ start: input }) },
          cancel: async (input: unknown) => { calls.push({ cancel: input }) },
        }),
      },
      tabs: {
        list: () => [{ active: true, session: { id: "source", server: { id: server } } }],
        open: (session: unknown, options: unknown) => calls.push({ open: session, options }),
      },
      toast: { show: (toast: unknown) => {
        calls.push({ toast })
        return { dismiss: () => calls.push("dismiss") }
      } },
      dialogs: { confirm: async (input: unknown) => {
        calls.push({ confirm: input })
        return accepted
      } },
    } as never)
  })
  return { listeners, calls, dispose }
}

test.each([true, false])("desktop review settles the server draft (accepted=%s)", async (accepted) => {
  const gui = setup(accepted)
  try {
    await gui.listeners.draft!({
      location: { directory: "/project" },
      data: { draftID: "draft", sourceSessionID: "source", text: "Summary", files: [] },
    })
    expect(gui.calls).toContainEqual({ confirm: {
      title: "Review handoff", description: "Summary", confirm: "Start session", cancel: "Cancel",
    } })
    expect(gui.calls).toContainEqual(accepted
      ? { start: { draftID: "draft", text: "Summary", files: [] } }
      : { cancel: { draftID: "draft" } })
  } finally { gui.dispose() }
})

test("desktop shows progress, opens the continuation, and unregisters on unload", async () => {
  const gui = setup()
  await gui.listeners.status!({ data: { sourceSessionID: "source", state: "generating" } })
  await gui.listeners.started!({ data: { sourceSessionID: "source", sessionID: "next" } })
  expect(gui.calls).toContainEqual({ open: { server: "sidecar", id: "next" }, options: { focus: true } })
  expect(gui.calls).toContain("dismiss")
  gui.dispose()
  expect(Object.keys(gui.listeners)).toEqual([])
})

test("desktop ignores the same session ID on another server", async () => {
  const gui = setup(true, "remote")
  try {
    await gui.listeners.started!({ data: { sourceSessionID: "source", sessionID: "next" } })
    expect(gui.calls).toEqual([])
  } finally { gui.dispose() }
})
