import { metadataForKey, webAccount, webLinks } from "./account.mjs"
import { accountQueues, concurrency } from "./concurrency.mjs"
import { dashboard, resetButton } from "./dashboard.mjs"
import { SITE } from "./session.mjs"

const API = SITE + "/v1"
const SDK = "@ai-sdk/openai"
const PROVIDER = "ziro"
const KEYS = SITE + "/settings#keys"

function keyOf(auth) {
  const key = auth?.key ?? auth?.access
  return typeof key === "string" ? key.trim() : ""
}

function apiError(status) {
  const message = {
    401: "Ziro 拒绝了当前 API Key，请在原账号选择「重新登录 → Ziro API Key 登录」并填写有效密钥。",
    402: "Ziro 额度不足，请在控制台查看签到和重置卡。",
    403: "Ziro 拒绝访问，请检查密钥状态、数据授权和账号权限。",
    429: "Ziro 正在限流，请稍后重试。",
  }[status] ?? "Ziro 接口返回 HTTP " + status
  const error = new Error(message)
  if (status === 401) error.signIn = "expired"
  return error
}

// The model list is account-specific. Never substitute the public catalogue.
function catalog(payload) {
  const entries = payload?.data ?? payload?.models ?? payload
  if (!Array.isArray(entries)) throw new Error("Ziro 返回的模型列表格式异常。")
  const models = new Map()
  for (const entry of entries) {
    const id = typeof entry === "string" ? entry : entry?.id
    if (typeof id !== "string" || !id.trim() || id !== id.trim()) continue
    const limit = {}
    const context = entry.context_window ?? entry.context_length ?? entry.context
    const match = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(String(context))
    if (match) {
      const multiplier = { "": 1, k: 1_000, m: 1_000_000 }[match[2].toLowerCase()]
      const tokens = Number(match[1]) * multiplier
      if (Number.isSafeInteger(tokens) && tokens > 0) limit.context = tokens
    }
    if (Number.isSafeInteger(entry.max_output_tokens) && entry.max_output_tokens > 0) {
      limit.output = entry.max_output_tokens
    }
    models.set(id, {
      id, name: id, limit,
      api: { id, url: API, npm: SDK },
      provider: { api: API, npm: SDK },
      reasoning: true, tool_call: true,
      modalities: { input: ["text"], output: ["text"] },
      capabilities: {
        reasoning: true, toolcall: true, temperature: false, attachment: false,
        input: { text: true }, output: { text: true },
      },
    })
  }
  if (entries.length && !models.size) throw new Error("Ziro 模型列表缺少有效的模型 ID。")
  return Object.fromEntries(models)
}

function quotaCard(data) {
  const raw = data?.quota_available ?? data?.quota_balance
  if ((typeof raw !== "number" && typeof raw !== "string") || !String(raw).trim() || !Number.isFinite(Number(raw))) {
    throw new Error("Ziro 额度响应缺少有效余额。")
  }
  const balance = Number(raw)
  const level = String(data.level ?? "").trim()
  const plan = /^\d+$/.test(level) ? "L" + level : level
  const windows = [{ name: "可用额度", balance, unit: "额度" }]
  const limit = concurrency(data.effective_concurrency)
  if (limit) windows.push({ name: "账号并发上限", display: limit + " 路", aside: true })
  if (Array.isArray(data.available_models)) {
    windows.push({ name: "已解锁模型", display: data.available_models.length + " 个", aside: true })
  }
  return {
    kind: "balance", plan: plan ? "Ziro · " + plan : "Ziro",
    balance: String(balance) + " 额度", windows,
    actions: [resetButton, ...webLinks],
  }
}

export const ZiroPlugin = async (input = {}, options = {}) => {
  const fetchImpl = options.fetch ?? input.fetch ?? globalThis.fetch
  const queueFor = accountQueues(input.magpie)

  async function read(path, key, signal) {
    const timeout = AbortSignal.timeout(10_000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response
    try {
      stop.throwIfAborted()
      response = await fetchImpl(API + path, {
        method: "GET", signal: stop, redirect: "error", credentials: "omit",
        headers: { authorization: "Bearer " + key, accept: "application/json" },
      })
      if (response.ok) return await response.json()
      await response.body?.cancel()
    } catch {
      signal?.throwIfAborted()
      if (timeout.aborted) throw new Error("Ziro 查询超时，请稍后刷新。")
      throw new Error(response ? "Ziro 响应格式异常。" : "无法连接 Ziro，请检查网络和代理。")
    }
    throw apiError(response.status)
  }

  const web = webAccount(input, {
    fetchImpl, browser: options.browser,
    validateKey: async (key, signal) => quotaCard(await read("/quota", key, signal)),
  })

  async function authorize(values = {}, { signal, account } = {}) {
    const key = keyOf({ key: values.apiKey })
    if (!/^sk-ziro-[!-~]+$/.test(key)) return { type: "failed", error: "请填写完整的 Ziro API Key。" }
    try {
      quotaCard(await read("/quota", key, signal))
      const metadata = await metadataForKey(account, key, fetchImpl, signal)
      signal?.throwIfAborted()
      return { type: "success", key, ...(metadata ? { metadata } : {}) }
    } catch (error) {
      return { type: "failed", error: signal?.aborted ? "已取消登录" : error.message }
    }
  }

  async function models(_provider, { auth, signal } = {}) {
    const key = keyOf(auth)
    if (!key) return {}
    try {
      return catalog(await read("/models", key, signal))
    } catch (error) {
      if (error.signIn !== "expired") throw error
      // A transient refusal from the catalogue alone cannot invalidate a key.
      const quota = await read("/quota", key, signal)
      queueFor(auth, key).update(quota.effective_concurrency)
      if (Array.isArray(quota.available_models)) return catalog({ data: quota.available_models })
      throw new Error("Ziro 密钥额度可用，暂时无法读取模型列表。")
    }
  }

  async function usage(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth()
    const key = keyOf(auth)
    if (!key) return { error: "请先登录 Ziro。", windows: [] }
    const [quota, panel] = await Promise.allSettled([
      read("/quota", key, signal).then(data => ({ card: quotaCard(data), limit: concurrency(data.effective_concurrency) })),
      auth.metadata?.ziroSession ? web.usage(auth, signal) : undefined,
    ])
    signal?.throwIfAborted()
    const limit = quota.value?.limit ?? panel.value?.limit
    queueFor(auth, key).update(limit)
    if (panel.value) {
      const card = dashboard(panel.value, webLinks, limit)
      if (quota.reason) {
        // A working website session says nothing about the model API key.
        // A clean usage result would clear Magpie's model sign-in warning.
        card.signIn = quota.reason.signIn ?? "kept"
        card.windows.splice(1, 0, { name: "模型密钥", display: quota.reason.message, aside: true })
      } else {
        const models = quota.value.card.windows.find(item => item.name === "已解锁模型")
        if (models) card.windows.splice(1, 0, models)
      }
      return card
    }
    const message = panel.reason && web.failure(panel.reason)
    if (quota.reason) {
      const error = [message, quota.reason.message].filter(Boolean).join(" ")
      return { error, signIn: quota.reason.signIn ?? "kept", windows: [] }
    }
    const { card } = quota.value
    if (message) {
      card.windows.push({ name: "网页登录", display: message, aside: true })
      card.signIn = "kept"
    }
    return card
  }

  async function loader(getAuth) {
    const apiKey = keyOf(await getAuth())
    if (!apiKey) return {}
    return {
      apiKey, baseURL: API,
      async fetch(target, init = {}) {
        const request = target instanceof Request ? target : undefined
        const url = new URL(request?.url ?? String(target), API + "/")
        if (url.origin !== SITE || url.username || url.password) throw new Error("Ziro 密钥仅可用于 ziro.bot.cd。")
        const method = (init.method ?? request?.method ?? (init.body == null ? "GET" : "POST")).toUpperCase()
        const inference = method === "POST" && /^\/v1\/responses\/?$/.test(url.pathname)
        const query = method === "GET" && /^\/v1\/(?:quota|models(?:\/[^/]+)?)\/?$/.test(url.pathname)
        if (!inference && !query) {
          return Response.json({ error: {
            code: "unsupported_endpoint", type: "invalid_request_error",
            message: "Ziro 仅支持 Responses 推理，请使用 POST /v1/responses。",
          } }, { status: 400 })
        }
        const signal = init.signal ?? request?.signal
        signal?.throwIfAborted()
        const auth = await getAuth()
        const key = keyOf(auth)
        if (!key) throw new Error("请重新登录 Ziro。")
        const headers = new Headers(init.headers ?? request?.headers)
        for (const name of ["cookie", "proxy-authorization", "x-api-key", "x-goog-api-key", "host", "content-length"]) {
          headers.delete(name)
        }
        headers.set("authorization", "Bearer " + key)
        if (inference && !headers.has("content-type")) headers.set("content-type", "application/json")
        const send = () => fetchImpl(request ?? url, { ...init, method, headers, signal, credentials: "omit", redirect: "error" })
        if (!inference) return send()
        return queueFor(auth, key).run(
          async probeSignal => (await read("/quota", key, probeSignal)).effective_concurrency,
          async () => {
            if (keyOf(await getAuth()) !== key) throw new Error("Ziro 账号已切换，请重新发送请求。")
            signal?.throwIfAborted()
            return send()
          },
          signal,
        )
      },
    }
  }

  return {
    async config(config) {
      config.provider ??= {}
      config.provider[PROVIDER] = {
        ...config.provider[PROVIDER], name: "Ziro", website: SITE + "/", keysUrl: KEYS,
        api: API, npm: SDK, models: {},
      }
    },
    provider: { id: PROVIDER, models },
    auth: {
      provider: PROVIDER, loader, usage,
      action: web.action, checkin: web.checkin,
      same(first, second) {
        if (first?.key && first.key === second?.key) return true
        const id = first?.metadata?.ziroUserId
        if (id && second?.metadata?.ziroUserId) return id === second.metadata.ziroUserId
        return undefined
      },
      methods: [{
        type: "api", label: "Ziro API Key 登录", authorize,
        prompts: [{
          type: "password", key: "apiKey",
          message: "在 " + KEYS + " 创建并填入密钥。Ziro 会将完整编程会话提供给第三方用于模型训练和蒸馏。",
        }],
      }, web.chromeMethod],
    },
  }
}

export default ZiroPlugin
