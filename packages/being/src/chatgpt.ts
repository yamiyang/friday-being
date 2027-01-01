import { chatGPTAuthorization, openAIChatGPT } from '@kinyo/harness'
import type { PlanProvider } from './plan.js'

type ChatGPTCredential = {
  access: string
  refresh: string
  expires: number
  scope: string
  client: string
  subject: string
  label: string
}

/** ChatGPT plan account plugin backed by OpenAI's Sign in with ChatGPT flow. */
export function chatGPTPlan(now: () => number): PlanProvider {
  return {
    id: 'chatgpt',
    label: 'ChatGPT',
    title: 'ChatGPT 订阅',
    description: '可为该 Being 选择 ChatGPT 账号。订阅额度用于你主动发起的对话。',
    origin: 'https://auth.openai.com',
    limits: { day: 60, turn: 6 },
    begin({ host, redirect, existing, transport }) {
      const authorization = chatGPTAuthorization(transport, now)
      const saved = existing as ChatGPTCredential | undefined
      const pending = authorization.begin(host, redirect, saved?.client)
      return {
        url: pending.url,
        state: pending.state,
        async exchange(query) {
          const next = await authorization.exchange(pending, query)
          return { credential: next, subject: next.subject, label: next.label }
        },
      }
    },
    expires: (credential) => (credential as ChatGPTCredential).expires,
    token: (credential) => (credential as ChatGPTCredential).access,
    async refresh(credential, transport) {
      const saved = credential as ChatGPTCredential
      const renewed = await chatGPTAuthorization(transport, now).refresh(
        saved.client,
        saved.refresh,
        saved.scope,
      )
      return { ...saved, ...renewed }
    },
    models: (token, transport) => chatGPTAuthorization(transport, now).models(token),
    provider: ({ model, accessToken, transport }) =>
      openAIChatGPT({ model, accessToken, transport }),
  }
}
