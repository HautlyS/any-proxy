import type { Context } from 'hono'
import type { OpenAIRequest, ModelInfo } from '../types.ts'

export interface ModelProvider {
  readonly name: string
  enabled(): boolean
  chat(req: OpenAIRequest, c: Context): Promise<Response>
  models(): Promise<ModelInfo[]> | ModelInfo[]
}
