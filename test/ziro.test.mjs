import { test } from "node:test"
import assert from "node:assert/strict"
import ZiroPlugin from "../index.mjs"

const api = "https://ziro.bot.cd/v1"
const sample = "sk-ziro-offline-example"
const getAuth = async () => ({ key: sample })
const quota = { quota_balance: 1050, level: 1, effective_concurrency: 4, available_models: ["model-a", "model-b"] }

async function mockPlugin(transport) {
  const calls = []
  const fetch = async (target, init) => {
    // Bun 1.5 reports "include" on every constructed Request. Check the fetch argument itself.
    assert.equal(init.credentials, "omit")
    const request = new Request(target, init)
    calls.push(request)
    return transport(request)
  }
  return { ...await ZiroPlugin({ fetch }), calls }
}

test("登录和额度查询只使用密钥额度接口，0 余额有效", async () => {
  const plugin = await mockPlugin(() => Response.json({ ...quota, quota_balance: 0 }))
  const method = plugin.auth.methods[0]
  const config = {}
  await plugin.config(config)
  assert.equal(config.provider.ziro.npm, "@ai-sdk/openai")
  assert.equal(config.provider.ziro.api, api)
  assert.equal(plugin.auth.maxConcurrency, undefined)
  assert.deepEqual(await plugin.provider.models({}, {}), {})
  assert.deepEqual(await plugin.auth.loader(async () => undefined), {})
  assert.equal((await method.authorize({ apiKey: "wrong" })).type, "failed")
  assert.equal(plugin.calls.length, 0)
  assert.deepEqual(await method.authorize({ apiKey: "  " + sample + " " }), { type: "success", key: sample })
  const card = await plugin.auth.usage(getAuth)
  assert.equal(card.plan, "Ziro · L1")
  assert.equal(card.balance, "0 额度")
  assert.deepEqual(card.windows.map(row => row.display ?? row.balance), [0, "4 路", "2 个"])
  assert.equal(plugin.calls.length, 2)
  for (const r of plugin.calls) {
    assert.equal(r.url, api + "/quota")
    assert.equal(r.method, "GET")
    assert.equal(r.headers.get("authorization"), "Bearer " + sample)
    assert.equal(r.redirect, "error")
  }
  const consoleAction = await plugin.auth.action(getAuth, {}, { id: "console" })
  assert.equal(consoleAction.url, "https://ziro.bot.cd/console")
  assert.deepEqual(card.actions.map(a => a.label), ["重置卡", "打开控制台", "开发者名片"])
  assert.match((await plugin.auth.action(getAuth, {}, { id: card.actions[0].id })).message, /系统 Chrome/)
  await assert.rejects(plugin.auth.action(getAuth, {}, { id: "requests" }), /未知/)
  await assert.rejects(plugin.auth.action(getAuth, {}, { id: "other" }))
  assert.equal(plugin.calls.length, 2)
})

test("每把密钥分别刷新可用模型，保留上下文和原生 Responses 能力", async () => {
  const { provider, calls } = await mockPlugin(r => {
    const isFirst = r.headers.get("authorization") === "Bearer " + sample
    return Response.json({ data: isFirst ? [{ id: "a", context: "1M" }, { id: "b", context_window: 128000 }] : ["c"] })
  })
  const a = await provider.models({}, { auth: await getAuth() })
  assert.deepEqual(Object.keys(a), ["a", "b"])
  assert.equal(a.a.limit.context, 1_000_000)
  assert.equal(a.b.limit.context, 128000)
  assert.equal(a.a.api.npm, "@ai-sdk/openai")
  assert.equal(a.a.capabilities.toolcall, true)
  assert.equal(a.a.capabilities.reasoning, true)
  const b = await provider.models({}, { auth: { key: sample + "2" }, refresh: true })
  assert.deepEqual(Object.keys(b), ["c"])
  assert.equal(calls.length, 2)
  assert.ok(calls.every(r => r.method === "GET" && r.url === api + "/models"))
})

test("按原样转发工具、缓存键、上下文与 SSE，重登后使用最新密钥", async () => {
  const stream = 'event: response.completed\ndata: {"type":"response.completed"}\n\n'
  const { auth, calls } = await mockPlugin(request => request.method === "GET"
    ? Response.json(quota)
    : new Response(stream, { headers: { "content-type": "text/event-stream" } }))
  let key = sample
  const loader = await auth.loader(async () => ({ key }))
  key += "2"
  const body = JSON.stringify({ model: "a", input: [{ type: "function_call_output", call_id: "x", output: "ok" }],
    tools: [{ type: "function", name: "list_items" }], previous_response_id: "resp_1", prompt_cache_key: "keep", stream: true })
  const request = new Request(api + "/responses", { method: "POST", body, headers: {
    "content-type": "application/json", "idempotency-key": "once", authorization: "old", "x-api-key": "old", cookie: "test=drop",
  } })
  const response = await loader.fetch(request)
  assert.equal(await response.text(), stream)
  assert.deepEqual(calls.map(r => r.method), ["GET", "POST"])
  const [, sent] = calls
  assert.equal(await sent.text(), body)
  assert.equal(sent.headers.get("idempotency-key"), "once")
  assert.equal(sent.headers.get("authorization"), "Bearer " + key)
  assert.equal(sent.headers.get("cookie"), null)
  assert.equal(sent.headers.get("x-api-key"), null)
  assert.equal(sent.redirect, "error")
})

test("拦截其他域名、Chat Completions、站内写操作和已取消请求", async () => {
  const { auth, calls } = await mockPlugin(() => Response.json({}))
  const loader = await auth.loader(getAuth)
  await assert.rejects(loader.fetch("https://ziro.bot.cd.example.test/v1/responses", { method: "POST" }))
  await assert.rejects(loader.fetch("http://ziro.bot.cd/v1/quota"))
  for (const path of ["/v1/chat/completions", "/v1/responses/compact", "/api/checkin", "/api/keys"]) {
    const r = await loader.fetch(path, { method: "POST" })
    assert.equal(r.status, 400)
  }
  await assert.rejects(loader.fetch("responses", { body: "{}", signal: AbortSignal.abort() }))
  assert.equal(calls.length, 0)
})

test("返回上游限流和重试时间，单个请求只提交一次", async () => {
  const { auth, calls } = await mockPlugin(request => request.method === "GET" ? Response.json(quota) : Response.json({ error: { code: "CONCURRENCY_LIMIT" } },
    { status: 429, headers: { "retry-after": "8" } }))
  const loader = await auth.loader(getAuth)
  const response = await loader.fetch("responses", { body: '{"model":"a","input":"offline"}' })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "8")
  assert.equal(calls[1].headers.get("content-type"), "application/json")
  assert.deepEqual(calls.map(r => r.method), ["GET", "POST"])
  assert.equal((await response.json()).error.code, "CONCURRENCY_LIMIT")
  await (await loader.fetch("responses", { body: "{}" })).text()
  assert.deepEqual(calls.map(r => r.method), ["GET", "POST", "GET", "POST"])
})

test("处理失效密钥、异常响应及取消，错误信息不回显密钥", async () => {
  const { auth, calls } = await mockPlugin(() => new Response(sample, { status: 401 }))
  const failure = await auth.methods[0].authorize({ apiKey: sample })
  assert.equal(failure.type, "failed")
  assert.ok(!failure.error.includes(sample))
  assert.equal((await auth.usage(getAuth)).signIn, "expired")
  const cancelled = await auth.methods[0].authorize({ apiKey: sample }, { signal: AbortSignal.abort() })
  assert.equal(cancelled.type, "failed")
  assert.equal(calls.length, 2)
  const bad = await mockPlugin(() => Response.json({ error: sample }))
  assert.equal((await bad.auth.methods[0].authorize({ apiKey: sample })).type, "failed")
  assert.equal((await bad.auth.usage(getAuth)).signIn, "kept")
  await assert.rejects(bad.provider.models({}, { auth: await getAuth() }), /格式异常/)
})
