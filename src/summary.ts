import type { Plugin } from "@opencode/plugin"

export type SessionModel = Awaited<ReturnType<Plugin.Context["session"]["get"]>>["model"]

export async function assertSummaryModel(ctx: Plugin.Context, model: NonNullable<ReturnType<typeof parseSummaryModel>>) {
  const available = (await ctx.model.list()).data.find((item) => item.providerID === model.providerID && item.id === model.id && item.enabled)
  const name = `${model.providerID}/${model.id}`
  if (!available) throw new Error(`Handoff summary model is unavailable: ${name}`)
  if (model.variant !== undefined && !available.variants.some((variant) => variant.id === model.variant)) {
    throw new Error(`Handoff summary variant is unavailable: ${name}#${model.variant}`)
  }
}

/** Split only the first slash: model IDs may themselves contain slashes. */
export function parseSummaryModel(value: unknown) {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !/^[^/\s#]+\/[^\s#]+(?:#[^/\s#]+)?$/.test(value)) {
    throw new Error("summaryModel must be provider/model or provider/model#variant")
  }
  const [name, variant] = value.split("#")
  const slash = name!.indexOf("/")
  return {
    providerID: name!.slice(0, slash),
    id: name!.slice(slash + 1),
    ...(variant === undefined ? {} : { variant }),
  }
}
