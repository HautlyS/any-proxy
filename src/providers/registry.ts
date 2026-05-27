import type { ModelProvider } from './base.ts'

const providers = new Map<string, ModelProvider>()
let modelToProvider: Record<string, string> = {}
let allModels: { id: string; provider: string }[] = []
let modelNamePrefixes: string[] = []

export function registerProvider(prefix: string, provider: ModelProvider) {
  providers.set(prefix, provider)
  modelNamePrefixes = [...providers.keys()].sort((a, b) => b.length - a.length)
}

export function getProvider(model: string): ModelProvider | undefined {
  const lower = model.toLowerCase()

  // Try direct prefix match first (e.g., "deepseek-", "qwen-", "glm-")
  for (const prefix of modelNamePrefixes) {
    if (lower.startsWith(prefix)) {
      return providers.get(prefix)
    }
  }

  // Try splitting on "/" (all-hands.dev format: "provider/model")
  if (lower.includes('/')) {
    const parts = lower.split('/')
    const providerPart = parts[0]
    const modelPart = parts[parts.length - 1]

    // First: check if the provider part (before /) matches a known prefix
    // This handles cases like "openhands/minimax-m2.7" → route to openhands
    for (const prefix of modelNamePrefixes) {
      const baseName = prefix.endsWith('-') ? prefix.slice(0, -1) : prefix
      if (providerPart === baseName) {
        return providers.get(prefix)
      }
    }

    // Fallback: match the model part (after /) against prefixes
    // e.g., "litellm_proxy/deepseek-v4-flash" → model part matches deepseek-
    for (const prefix of modelNamePrefixes) {
      if (modelPart.startsWith(prefix)) {
        return providers.get(prefix)
      }
    }
  }

  // Try exact match against known model IDs
  for (const [modelId, providerPrefix] of Object.entries(modelToProvider)) {
    if (lower === modelId.toLowerCase()) {
      return providers.get(providerPrefix)
    }
  }

  return undefined
}

function getPrimaryPrefix(provider: ModelProvider): string | undefined {
  for (const [prefix, p] of providers) {
    if (p === provider) return prefix
  }
  return undefined
}

export async function buildModelIndex(): Promise<{ id: string; provider: string }[]> {
  const seenProviders = new Set<ModelProvider>()
  const seenIds = new Set<string>()
  const result: { id: string; provider: string }[] = []

  for (const [prefix, provider] of providers) {
    if (!provider.enabled() || seenProviders.has(provider)) continue
    seenProviders.add(provider)

    try {
      const models = await provider.models()
      const primaryPrefix = getPrimaryPrefix(provider) || prefix
      for (const m of models) {
        if (seenIds.has(m.id)) continue
        seenIds.add(m.id)
        result.push({ id: m.id, provider: primaryPrefix })
        modelToProvider[m.id] = primaryPrefix
      }
    } catch {}
  }

  allModels = result
  return result
}

export function getAllModels() {
  return allModels
}

export function getModelProviderMap() {
  return modelToProvider
}
