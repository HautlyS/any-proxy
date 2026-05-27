import type { Context, Next } from 'hono'
import { config } from '../config.ts'

export async function authMiddleware(c: Context, next: Next) {
  if (!config.apiKey) return next()

  const authHeader = c.req.header('Authorization')
  const xApiKey = c.req.header('X-API-Key')
  const provided = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7)
    : xApiKey

  if (!provided || provided !== config.apiKey) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  return next()
}
