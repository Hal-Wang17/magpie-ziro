import { test } from "node:test"
import assert from "node:assert/strict"
import { setImmediate as tick } from "node:timers/promises"
import ZiroPlugin from "../index.mjs"

const first = async () => ({ key: "sk-ziro-first-fixture" })
const second = async () => ({ key: "sk-ziro-second-fixture" })

function quota(limit) {
  return Response.json({ quota_balance: 1, effective_concurrency: limit })
}

function send(loader, signal) {
  return loader.fetch("responses", { method: "POST", body: "{}", signal })
}

test("同一账号多路流式请求共用一个上限，独立账号可同时发送", async () => {
  const probes = []
  const streams = []
  const plugin = await ZiroPlugin({ fetch(url, init) {
    const label = new Headers(init.headers).get("authorization")
    const account = label.includes("first") ? "first" : "second"
    if (init.method === "GET") {
      probes.push(account)
      return quota(account === "first" ? "1" : 2)
    }
    return new Response(new ReadableStream({
      start(controller) { streams.push({ account, controller }) },
    }), { status: 201, headers: { "content-type": "text/event-stream", "x-request-id": "fixture" } })
  } })
  const a = await plugin.auth.loader(first)
  const a2 = await plugin.auth.loader(first)
  const b = await plugin.auth.loader(second)
  const current = send(a)
  const waiting = send(a2)
  const [stream, b1, b2] = await Promise.all([current, send(b), send(b)])
  assert.deepEqual(probes, ["first", "second"])
  assert.deepEqual(streams.map(s => s.account), ["first", "second", "second"])
  assert.equal(stream.status, 201)
  assert.equal(stream.headers.get("x-request-id"), "fixture")
  const reader = stream.body.getReader()
  streams[0].controller.enqueue(new TextEncoder().encode("event: partial\n\n"))
  assert.equal((await reader.read()).done, false)
  await b1.body.cancel()
  await b2.body.cancel()
  await tick()
  assert.equal(streams.length, 3)
  streams[0].controller.close()
  assert.equal((await reader.read()).done, true)
  await (await waiting).body.cancel()
  assert.equal(streams[3].account, "first")
})

test("上限升至 6 时唤醒排队请求，降至 1 时等待在途请求结束", async () => {
  let limit = 1
  let started = 0
  const plugin = await ZiroPlugin({ fetch(_url, init) {
    if (init.method === "GET") return quota(limit)
    started++
    return new Response(new ReadableStream())
  } })
  const loader = await plugin.auth.loader(first)
  const active = await send(loader)
  const queued = Array.from({ length: 6 }, () => send(loader))
  await tick()
  assert.equal(started, 1)
  limit = 6
  await plugin.auth.usage(first)
  const more = await Promise.all(queued.slice(0, 5))
  assert.equal(started, 6)
  limit = 1
  await plugin.auth.usage(first)
  await Promise.all(more.map(response => response.body.cancel()))
  await tick()
  assert.equal(started, 6)
  await active.body.cancel()
  await (await queued[5]).body.cancel()
  assert.equal(started, 7)
})

test("额度探测合并，取消等待和中止流式响应释放名额，旧结果不会覆盖新额度", async () => {
  const slow = Promise.withResolvers()
  let reads = 0
  let sent = 0
  const plugin = await ZiroPlugin({ fetch(_url, init) {
    if (init.method === "GET") return ++reads === 1 ? slow.promise : quota(1)
    sent++
    return new Response(new ReadableStream())
  } })
  const loader = await plugin.auth.loader(first)
  const abortFirst = new AbortController()
  const abortNext = new AbortController()
  const active = send(loader, abortFirst.signal)
  const skipped = send(loader, abortNext.signal)
  const last = send(loader)
  await tick()
  assert.equal(reads, 1)
  abortNext.abort()
  await assert.rejects(skipped, { name: "AbortError" })
  await plugin.auth.usage(first)
  const stream = await active
  slow.resolve(quota(8))
  await tick()
  assert.equal(sent, 1)
  abortFirst.abort()
  await assert.rejects(stream.text())
  await (await last).body.cancel()
  assert.equal(sent, 2)
})

test("额度读取失败时初始 4 路，请求出错和空响应释放名额", async () => {
  let count = 0
  const started = []
  const plugin = await ZiroPlugin({ fetch(_url, init) {
    if (init.method === "GET") return new Response(null, { status: 503 })
    if (++count === 5) throw new Error("offline")
    if (count === 6) return new Response(null, { status: 204 })
    return new Response(new ReadableStream({ start(controller) { started.push(controller) } }))
  } })
  const loader = await plugin.auth.loader(first)
  const tasks = Array.from({ length: 7 }, () => send(loader))
  const active = await Promise.all(tasks.slice(0, 4))
  assert.equal(count, 4)
  started[0].error(new Error("broken stream"))
  await assert.rejects(active[0].text(), /broken stream/)
  await assert.rejects(tasks[4], /offline/)
  assert.equal((await tasks[5]).status, 204)
  await (await tasks[6]).body.cancel()
  await Promise.all(active.slice(1).map(r => r.body.cancel()))
  assert.equal(count, 7)
})

test("模型列表单次 401 采用此密钥额度接口返回的可用模型", async () => {
  const plugin = await ZiroPlugin({ fetch(url) {
    if (url.endsWith("/models")) return new Response(null, { status: 401 })
    return Response.json({ quota_balance: 0, available_models: ["account-model"], effective_concurrency: 2 })
  } })
  const models = await plugin.provider.models({}, { auth: await first() })
  assert.deepEqual(Object.keys(models), ["account-model"])
})

test("排队时更换密钥会取消旧请求，释放名额给新请求", async () => {
  let sent = 0
  let auth = await first()
  const plugin = await ZiroPlugin({
    magpie: { account: () => "ziro#fixture" },
    fetch(_url, init) {
      if (init.method === "GET") return quota(1)
      sent++
      return new Response(new ReadableStream())
    },
  })
  const loader = await plugin.auth.loader(async () => auth)
  const current = await send(loader)
  const stale = send(loader)
  await tick()
  auth = await second()
  const next = send(loader)
  await tick()
  assert.equal(sent, 1)
  await current.body.cancel()
  await assert.rejects(stale, /账号已切换/)
  await (await next).body.cancel()
  assert.equal(sent, 2)
})
