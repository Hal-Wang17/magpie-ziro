import { test } from "node:test"
import assert from "node:assert/strict"
import ZiroPlugin from "../index.mjs"
import { loginArgs, proxyArgs } from "../browser.mjs"
import { resetState } from "../dashboard.mjs"
import { openSession, scopedCookies, sealSession, SITE } from "../session.mjs"

const key = "sk-ziro-offline-fixture"
const session = "fixture=offline"
const saved = await sealSession(session)
const getAuth = async () => ({ type: "api", key, metadata: { ziroSession: saved, ziroUserId: "user-a" } })

function account() {
  return {
    user: { id: "user-a", username: "offline", level: 1, quotaAvailable: 23 },
    growth: { level: 1, score: 7, nextFloor: 300, todayEarned: 5, dailyCap: 100, activeDeliveryDays: 1, l2MinActiveDays: 3, remaining: 293 },
    checkin: { checkedInToday: false, reward: 50, streak: 2, nextStreak: 3 },
    resetCards: {
      monthlyRemaining: 3, monthlyLimit: 3, monthlyUnlocked: true, bonusRemaining: 1, maxQuotaForRedeem: 50,
      currentQuotaAvailable: 23, canRedeemNow: true, quotaEligible: true, quotaPerCard: 404, usableRemaining: 4,
    },
  }
}

async function fixture(handle, options = {}) {
  const calls = []
  let closed = 0
  const fetch = async (target, init) => {
    const url = new URL(target)
    assert.equal(url.origin, SITE)
    const headers = new Headers(init.headers)
    const path = url.pathname + url.search
    calls.push([init.method, path])
    if (path.startsWith("/v1/")) {
      assert.equal(headers.get("authorization"), "Bearer " + key)
      assert.equal(headers.has("cookie"), false)
      if (options.api) return options.api(path)
      if (path === "/v1/quota") return Response.json({ quota_balance: 23, level: 1, available_models: ["example"] })
      return Response.json({ data: [{ id: "example" }] })
    }
    assert.equal(headers.get("cookie"), session)
    assert.equal(headers.has("authorization"), false)
    assert.equal(headers.get("origin"), SITE)
    assert.equal(init.redirect, "manual")
    if (init.method === "POST") {
      assert.equal(headers.get("content-type"), "application/json")
      assert.deepEqual(JSON.parse(init.body), path === "/api/keys" ? { name: "Magpie" } : {})
    }
    return handle(path, init)
  }
  const browser = async ({ proxy }) => {
    assert.equal(proxy, "")
    return { login: async () => session, close: async () => { closed++ } }
  }
  const plugin = await ZiroPlugin({ fetch, magpie: { proxy: async () => "" }, ...options }, { browser })
  return { ...plugin, calls, closed: () => closed, login: plugin.auth.methods[1].authorize }
}

test("人工验证使用独立的普通 Chrome 窗口，仅在关窗后读取会话", () => {
  const args = loginArgs("test profile", "http://127.0.0.1:8000")
  assert.ok(args.includes("--user-data-dir=test profile"))
  assert.ok(args.includes("--proxy-server=http://127.0.0.1:8000"))
  assert.ok(args.includes("--new-window"))
  assert.equal(args.at(-1), SITE + "/login?next=%2Fconsole")
  assert.ok(args.every(arg => !/^--(?:remote-debugging|headless|enable-automation)/.test(arg)))
})

test("Chrome 登录只导入 Ziro 站点的有效会话，代理遵循宿主设置", () => {
  assert.equal(scopedCookies([
    { name: "fixture", value: "offline", domain: "ziro.bot.cd", expires: -1 },
    { name: "skip", value: "foreign", domain: "notziro.bot.cd" },
    { name: "old", value: "expired", domain: "ziro.bot.cd", expires: 1 },
    { name: "invalid", value: "a\nb", domain: "ziro.bot.cd" },
  ]), session)
  assert.deepEqual(proxyArgs(""), ["--no-proxy-server"])
  assert.deepEqual(proxyArgs("socks5h://127.0.0.1:8000"), ["--proxy-server=socks5://127.0.0.1:8000"])
  assert.deepEqual(proxyArgs(undefined), [])
})

test("重新登录复用旧密钥，保存网页会话并处理站点轮换", async () => {
  const app = await fixture(path => {
    if (path === "/api/me") return Response.json(account())
    return Response.json({ keys: [{ status: "ACTIVE", prefix: key.slice(0, 14) }] }, {
      headers: { "set-cookie": "fixture=next; Path=/; HttpOnly" },
    })
  })
  const flow = await app.login({ keyMode: "reuse" }, { account: { key } })
  assert.match(flow.instructions, process.platform === "win32" ? /控制台.*自动关闭/ : /控制台.*手动关闭/)
  const result = await flow.callback()
  assert.equal(result.type, "success")
  assert.equal(result.key, key)
  assert.equal(app.closed(), 1)
  assert.equal(await openSession(result.metadata.ziroSession), "fixture=next")
  if (process.platform === "win32") assert.ok(!JSON.stringify(result.metadata).includes("fixture=next"))
  const reauth = await app.auth.methods[0].authorize({ apiKey: key }, { account: result })
  assert.deepEqual(reauth.metadata, result.metadata)
  assert.ok(app.calls.every(([method]) => method === "GET"))
})

test("账号或密钥不匹配时停止绑定，取消登录会关闭浏览器", async () => {
  const app = await fixture(path => path === "/api/me" ? Response.json(account()) : Response.json({ keys: [] }))
  const manual = await app.login({ keyMode: "manual", apiKey: key })
  assert.equal((await manual.callback()).type, "failed")
  const other = await app.login({ keyMode: "create" }, { account: { metadata: { ziroUserId: "different" } } })
  assert.equal((await other.callback()).type, "failed")
  const cancelled = await app.login({ keyMode: "create" })
  await cancelled.cancel()
  assert.equal(app.closed(), 3)
  assert.ok(app.calls.every(([method]) => method === "GET"))
})

test("在原账号上换密钥会校验网页归属，保留同一账号会话并拒绝其他密钥", async () => {
  const previous = { ...await getAuth(), key: "sk-ziro-old-fixture" }
  const item = { status: "ACTIVE", prefix: key.slice(0, 14) }
  const app = await fixture(path => Response.json(path === "/api/me" ? account() : { keys: [item] }))
  const replace = () => app.auth.methods[0].authorize({ apiKey: key }, { account: previous })
  const result = await replace()
  assert.equal(result.type, "success")
  assert.equal(result.key, key)
  assert.deepEqual(result.metadata, previous.metadata)
  assert.equal(app.auth.same(previous, result), true)
  item.prefix = "sk-ziro-foreign"
  assert.match((await replace()).error, /不匹配/)
  assert.ok(app.calls.every(([method]) => method === "GET"))
})

test("模型列表与额度拒绝同一密钥时，网页成功不会误报已恢复", async () => {
  let status = 401
  const me = { ...account(), concurrency: { active: 1, limit: 6 } }
  const app = await fixture(path => Response.json(path === "/api/me" ? me : {}), {
    api: () => Response.json({ quota_balance: 23, effective_concurrency: 8 }, { status }),
  })
  await assert.rejects(app.provider.models({}, { auth: await getAuth() }), { signIn: "expired" })
  const card = await app.auth.usage(getAuth)
  assert.equal(card.signIn, "expired")
  assert.match(card.windows[1].display, /API Key 登录/)
  assert.ok(card.windows.some(w => w.name === "每日签到"))
  assert.match(card.windows.find(w => w.name === "账号并发").display, /1\/6 路/)
  status = 503
  assert.equal((await app.auth.usage(getAuth)).signIn, "kept")
  status = 200
  const recovered = await app.auth.usage(getAuth)
  assert.equal(recovered.signIn, undefined)
  assert.equal(recovered.windows.some(w => w.name === "模型密钥"), false)
  assert.match(recovered.windows.find(w => w.name === "账号并发").display, /1\/8 路/)
})

test("只有明确选择新建才发送一次密钥创建请求", async () => {
  const app = await fixture(path => Response.json(path === "/api/me" ? account() : { key }))
  const flow = await app.login({ keyMode: "create" })
  const result = await flow.callback()
  assert.equal(result.key, key)
  assert.deepEqual(app.calls, [["GET", "/api/me"], ["POST", "/api/keys"]])
})

test("面板显示名片与用量，普通刷新仅查询，单项异常保留其他数据", async () => {
  const app = await fixture(path => {
    if (path === "/api/me") return Response.json(account())
    if (path === "/api/me/card") return Response.json({ card: {
      username: "offline", title: "Developer", seasonRank: 2, seasonTotalUsers: 40, contributionPct: 0.7,
      toolRate: 0.65, cacheRate: 0.72, peakContext: 127000, longestSessionTurns: 35,
    } })
    return Response.json({}, { status: 503 })
  })
  const card = await app.auth.usage(getAuth)
  assert.equal(card.balance, "23 额度")
  const fields = Object.fromEntries(card.windows.map(w => [w.name, w.display]))
  assert.match(fields["工程能力"], /65%.*72%/)
  assert.match(fields["赛季排名"], /#2\/40.*0\.7%/)
  assert.match(fields["会话深度"], /127,000.*35/)
  assert.match(fields["近 24h 用量"], /暂时/)
  assert.match(fields["已解锁模型"], /1 个/)
  assert.deepEqual(card.actions.map(a => a.id), ["checkin", "redeem-monthly", "console", "card"])
  assert.deepEqual(card.actions.map(a => a.label), ["立即签到", "重置卡", "打开控制台", "开发者名片"])
  assert.match(card.actions[1].confirm, /1 张月卡/)
  assert.ok(app.calls.every(([method]) => method === "GET"))
})

test("手动与定时签到并发时只提交一次，已签到时只读", async () => {
  const me = account()
  const app = await fixture(path => {
    if (path === "/api/me") return Response.json(me)
    me.checkin.checkedInToday = true
    return Response.json({ reward: 100, trustReward: 15, levelBonusQuota: 400 })
  })
  const [result, action] = await Promise.all([
    app.auth.checkin(getAuth), app.auth.action(getAuth, {}, { id: "checkin" }),
  ])
  assert.equal(result.outcome, "claimed")
  assert.equal(result.credit, 500)
  assert.equal(result.streak, 3)
  assert.match(action.message, /信任分 \+15/)
  assert.match(new Date(result.until).toISOString(), /T16:00:00\.000Z$/)
  assert.equal((await app.auth.checkin(getAuth)).outcome, "done")
  assert.deepEqual(app.calls.filter(([method]) => method === "POST"), [["POST", "/api/checkin"]])
})

test("404 卡遵循解锁、额度、冷却、风控和服务端可用性，月卡优先", () => {
  const me = account()
  const state = patch => resetState({ ...me, resetCards: { ...me.resetCards, ...patch } })
  assert.equal(state({}).action.id, "redeem-monthly")
  assert.equal(state({ monthlyUnlocked: false }).action.id, "redeem-bonus")
  for (const patch of [
    { monthlyUnlocked: false, bonusRemaining: 0 }, { riskBlocked: true }, { cooldownRemainingSec: 20 },
    { canRedeemNow: false }, { currentQuotaAvailable: 50 }, { quotaEligible: false }, { usableRemaining: 0 },
  ]) assert.equal(state(patch).action, undefined)
})

test("签到后重置卡仍在控制台前，冷却时点击显示剩余时间", async () => {
  const me = account()
  me.checkin.checkedInToday = true
  me.resetCards.cooldownRemainingSec = 60
  const app = await fixture(path => Response.json(path === "/api/me" ? me : {}))
  const card = await app.auth.usage(getAuth)
  assert.deepEqual(card.actions.map(a => a.label), ["重置卡", "打开控制台", "开发者名片"])
  const [button] = card.actions
  assert.equal(button.confirm, undefined)
  const result = await app.auth.action(getAuth, {}, { id: button.id })
  assert.match(result.message, /冷却剩余 60 秒/)
  assert.ok(app.calls.every(([method]) => method === "GET"))
})

test("缺少卡信息时保留按钮，资格变更时先刷新确认，再允许核销", async () => {
  const me = account()
  delete me.resetCards
  const app = await fixture(path => Response.json(path === "/api/me" ? me : {}))
  const card = await app.auth.usage(getAuth)
  const button = card.actions.find(action => action.label === "重置卡")
  assert.equal(button.id, "reset-status")
  const check = () => app.auth.action(getAuth, {}, { id: button.id })
  assert.match((await check()).message, /暂未获取/)
  me.resetCards = { ...account().resetCards, monthlyRemaining: 0 }
  assert.match((await check()).message, /刷新.*确认/)
  const refreshed = await app.auth.usage(getAuth)
  assert.equal(refreshed.actions[1].id, "redeem-bonus")
  assert.match(refreshed.actions[1].confirm, /永久赠卡.*404/)
  assert.ok(app.calls.every(([method]) => method === "GET"))
})

test("核销前重新读状态，月卡切换为赠卡须再次确认，重复点击只扣一张", async () => {
  const me = account()
  me.resetCards.monthlyRemaining = 0
  const app = await fixture(path => Response.json(path === "/api/me" ? me : { quotaAvailable: 427 }))
  const use = id => app.auth.action(getAuth, {}, { id })
  await assert.rejects(use("redeem-monthly"), /变更/)
  const results = await Promise.all([use("redeem-bonus"), use("redeem-bonus")])
  assert.match(results[0].message, /427/)
  assert.deepEqual(app.calls.filter(([method]) => method === "POST"), [["POST", "/api/me/reset-cards/redeem"]])
})

test("网页会话过期保留模型密钥，纯密钥账号也能继续查询", async () => {
  const app = await fixture(() => new Response(null, { status: 401 }))
  const usage = await app.auth.usage(getAuth)
  assert.equal(usage.balance, "23 额度")
  assert.equal(usage.signIn, "kept")
  assert.deepEqual(usage.actions.map(a => a.label), ["重置卡", "打开控制台", "开发者名片"])
  await assert.rejects(app.auth.action(getAuth, {}, { id: usage.actions[0].id }), /网页会话已失效/)
  assert.match(usage.windows.at(-1).display, /重新.*登录/)
  assert.equal((await app.auth.checkin(getAuth)).outcome, "action_required")
  assert.equal((await app.auth.checkin(async () => ({ key }))).outcome, "ineligible")
  assert.ok(app.calls.every(([method]) => method === "GET"))
})
