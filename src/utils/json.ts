export function robustParseJSON(text: string): unknown {
  let cleaned = text.trim()

  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  }

  try {
    return JSON.parse(cleaned)
  } catch {
    cleaned = cleaned
      .replace(/,\s*([}\]])/g, '$1')
      .replace(/([{,]\s*)(\w+)(\s*:)/g, '$1"$2"$3')
      .replace(/:\s*'([^']+)'/g, ':"$1"')

    try {
      return JSON.parse(cleaned)
    } catch {
      const braceCount = (cleaned.match(/{/g) || []).length
      const closeCount = (cleaned.match(/}/g) || []).length
      for (let i = 0; i < braceCount - closeCount; i++) cleaned += '}'

      try {
        return JSON.parse(cleaned)
      } catch {
        return null
      }
    }
  }
}
