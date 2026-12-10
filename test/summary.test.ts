import { expect, test } from "bun:test"
import { parseSummaryModel } from "../src/summary"

test("summary model is optional and preserves namespaced model IDs and explicit variants", () => {
  expect(parseSummaryModel(undefined)).toBeUndefined()
  expect(parseSummaryModel("openrouter/org/model")).toEqual({ providerID: "openrouter", id: "org/model" })
  expect(parseSummaryModel("openai/gpt-6.1-terra#none")).toEqual({
    providerID: "openai", id: "gpt-6.1-terra", variant: "none",
  })
})

test.each(["", "model", "/model", "provider/", "p/m#", "p/m#v#v", " p/m", false, null])(
  "rejects invalid summaryModel %j",
  (value) => expect(() => parseSummaryModel(value)).toThrow("summaryModel must be"),
)
