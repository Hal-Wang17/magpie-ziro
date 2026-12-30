import { openChrome } from "./browser.mjs"
import { concurrency } from "./concurrency.mjs"
import { resetButton, resetState } from "./dashboard.mjs"
import { openSession, panelClient, PanelError, RELOGIN, sealSession, SITE } from "./session.mjs"

const links = [
  { id: "console", label: "打开控制台", path: "/console" },
  { id: "card", label: "开发者名片", path: "/card" },
]
export const webLinks = links.map(({ id, label }) => ({ id, label }))
const needBrowser = "请在该账号上选择系统 Chrome 重新登录，启用签到、重置卡和名片。"
const keyPattern = /^sk-ziro-[!-~]+$/

function failure(error) {
  return error instanceof PanelError ? error.message : "Ziro 网页请求未完成，请稍后再试。"
}

function nextMidnight() {
  const offset = 8 * 3600_000
  const day = 24 * 3_600_000
  return (Math.floor((Date.now() + offset) / day) + 1) * day - offset
}

async function claim(panel, me) {
  const status = me.checkin
  if (status?.checkedInToday === true) {
    return { outcome: "done", streak: status.streak, message: "今日已签到", until: nextMidnight() }
  }
  if (status?.checkedInToday !== false) throw new PanelError("未能确定今日签到状态，请刷新后重试。")
  const result = await panel.request("checkin")
  if (result.alreadyCheckedIn) return { outcome: "done", message: "今日已签到", until: nextMidnight() }
  if (!Number.isFinite(result.reward)) throw new PanelError("签到结果待确认，请刷新账号。")
  const credit = result.reward + (Number.isFinite(result.levelBonusQuota) ? result.levelBonusQuota : 0)
  const trust = result.trustReward > 0 ? "，信任分 +" + result.trustReward : ""
  return {
    outcome: "claimed", credit, streak: result.streak ?? status.nextStreak,
    message: "签到成功，额度 +" + credit + trust, until: nextMidnight(),
  }
}

async function redeem(panel, me, id) {
  const state = resetState(me)
  if (!state.action) throw new PanelError(state.message)
  if (state.action.id !== id) throw new PanelError("可用卡类型已变更，请刷新后重新确认。")
  const result = await panel.request("redeem")
  const balance = result.quotaAvailable ?? result.quotaBalance
  if (!Number.isFinite(balance) && !result.resetCards) throw new PanelError("核销结果待确认，请刷新账号。")
  const suffix = Number.isFinite(balance) ? "，当前可用 " + balance + " 额度" : ""
  return { message: "已核销 1 张重置卡" + suffix }
}

async function matchKey(panel, key) {
  const { keys } = await panel.request("keys")
  const matches = Array.isArray(keys) && keys.some(item => item?.status === "ACTIVE" &&
    typeof item.prefix === "string" && item.prefix.length > 8 && key.startsWith(item.prefix))
  if (!matches) throw new PanelError("当前密钥与 Ziro 网页账号的有效密钥不匹配，请核对账号及密钥。")
}

export async function metadataForKey(account, key, fetchImpl, signal) {
  const metadata = account?.metadata
  if (!metadata?.ziroSession) return undefined
  if (account.key === key) return metadata
  const cookie = await openSession(metadata.ziroSession)
  const panel = panelClient(fetchImpl, cookie, signal)
  await panel.account(metadata.ziroUserId)
  await matchKey(panel, key)
  if (panel.cookie === cookie) return metadata
  return { ...metadata, ziroSession: await sealSession(panel.cookie) }
}

async function loginKey(panel, values, account, validate) {
  const manual = values.keyMode === "manual"
  const key = manual ? String(values.apiKey ?? "").trim() : account?.key
  if (key && values.keyMode !== "create") {
    if (!keyPattern.test(key)) throw new PanelError("请填写完整的 Ziro API Key。")
    await matchKey(panel, key)
    try { await validate(key) } catch {
      throw new PanelError("Ziro 密钥校验失败，请检查密钥及网络后重新登录。")
    }
    return key
  }
  if (values.keyMode !== "create") throw new PanelError("请从已有账号重新登录，或选择填写已有密钥或新建密钥。")
  const created = await panel.request("create")
  if (typeof created.key !== "string" || !keyPattern.test(created.key)) {
    throw new PanelError("Ziro 未返回完整密钥，请在官网设置中检查本次创建结果。")
  }
  return created.key
}

export function webAccount(input, { fetchImpl, validateKey, browser = openChrome }) {
  const pending = new Map()
  const chromeMethod = {
    type: "oauth", label: "系统 Chrome 登录（签到、404 重置卡、控制台与名片）",
    prompts: [
      {
        type: "select", key: "keyMode", message: "选择 Ziro 模型密钥。Ziro 会将完整编程会话提供给第三方用于训练及蒸馏。",
        options: [
          { value: "reuse", label: "复用当前 Magpie 账号的密钥（重新登录）" },
          { value: "manual", label: "填写已有的 Ziro API Key" },
          { value: "create", label: "在 Ziro 创建一把名为 Magpie 的新密钥" },
        ],
      },
      {
        type: "password", key: "apiKey", message: "填写与网页登录账号匹配的 Ziro API Key",
        when: { key: "keyMode", op: "eq", value: "manual" },
      },
    ],
    async authorize(values = {}, { account, signal } = {}) {
      if (values.keyMode === "reuse" && !account?.key) {
        return { type: "failed", error: "请从已有账号重新登录，或选择填写或新建密钥。" }
      }
      if (values.keyMode === "manual" && !keyPattern.test(String(values.apiKey ?? "").trim())) {
        return { type: "failed", error: "请填写完整的 Ziro API Key。" }
      }
      try {
        const proxy = await input.magpie?.proxy?.(SITE)
        const window = await browser({ proxy, signal })
        return {
          url: "", method: "auto", opened: true,
          instructions: process.platform === "win32"
            ? "请在 5 分钟内用弹出的 Chrome 完成验证并登录 Ziro。让控制台保持可见，显示账号信息后窗口会自动关闭。若窗口仍在，可手动关闭本次临时窗口。"
            : "请在 5 分钟内用弹出的 Chrome 完成验证并登录 Ziro。看到控制台的账号信息后，请手动关闭本次临时窗口。",
          cancel: window.close,
          async callback(_code, { signal: callbackSignal } = {}) {
            const stop = callbackSignal ?? signal
            try {
              const cookie = await window.login(stop)
              const panel = panelClient(fetchImpl, cookie, stop)
              const me = await panel.account(account?.metadata?.ziroUserId)
              const userId = String(me.user.id)
              // Check local storage before creating a one-time key, then keep any
              // session rotation returned by the key endpoint.
              const before = panel.cookie
              let session = await sealSession(before)
              const key = await loginKey(panel, values, account, value => validateKey(value, stop))
              if (panel.cookie !== before) session = await sealSession(panel.cookie)
              stop?.throwIfAborted()
              return {
                type: "success", key,
                metadata: { ziroUserId: userId, ziroSession: session },
              }
            } catch (error) {
              return { type: "failed", error: stop?.aborted ? "已取消登录" : failure(error) }
            } finally {
              await window.close()
            }
          },
        }
      } catch (error) {
        return { type: "failed", error: signal?.aborted ? "已取消登录" : failure(error) }
      }
    },
  }

  // Magpie's account lock also serializes session rotation across plugin hosts.
  async function withPanel(auth, signal, task) {
    const { ziroSession, ziroUserId } = auth?.metadata ?? {}
    if (!ziroSession || !ziroUserId) throw new PanelError(needBrowser)
    async function run(stored) {
      const current = stored ?? auth
      if (current.metadata?.ziroUserId !== ziroUserId || current.key !== auth.key) {
        throw new PanelError("Ziro 账号已切换，请刷新。")
      }
      signal?.throwIfAborted()
      const cookie = await openSession(current.metadata.ziroSession)
      const panel = panelClient(fetchImpl, cookie, signal)
      const me = await panel.account(ziroUserId)
      try {
        return await task(panel, me)
      } finally {
        if (panel.cookie && panel.cookie !== cookie && input.client?.auth?.set) {
          const updated = await sealSession(panel.cookie)
          await input.client.auth.set({ path: { id: "ziro" }, body: {
            ...current, metadata: { ...current.metadata, ziroSession: updated },
          } })
        }
      }
    }
    if (typeof input.client?.auth?.lock === "function") {
      let called = false
      const result = await input.client.auth.lock({ path: { id: "ziro" } }, current => {
        called = true
        if (!current) throw new PanelError(RELOGIN)
        return run(current)
      })
      if (called) return result
    }
    return run(auth)
  }

  async function usage(auth, signal) {
    return withPanel(auth, signal, async (panel, me) => {
      if (!Number.isFinite(me.user.quotaAvailable ?? me.user.quota)) throw new PanelError("Ziro 控制台未返回有效余额。")
      const [card, summary] = await Promise.allSettled([panel.request("card"), panel.request("summary")])
      signal?.throwIfAborted()
      const limit = concurrency(me.concurrency?.limit) ?? concurrency(me.benefits?.effectiveConcurrency)
      return { me, card: card.value?.card, summary: summary.value, limit }
    })
  }

  function reward(auth, id, signal) {
    const user = auth?.metadata?.ziroUserId
    if (!user) throw new PanelError(needBrowser)
    const previous = pending.get(user)
    if (previous) {
      if (previous.id === id) return previous.task
      throw new PanelError("该账号正在处理另一项操作，请稍后刷新。")
    }
    const task = withPanel(auth, signal, (panel, me) => id === "checkin" ? claim(panel, me) : redeem(panel, me, id))
      .finally(() => pending.delete(user))
    pending.set(user, { id, task })
    return task
  }

  async function checkin(getAuth, _provider, { signal } = {}) {
    const auth = await getAuth()
    if (!auth?.metadata?.ziroSession) return { outcome: "ineligible", message: needBrowser }
    try {
      return await reward(auth, "checkin", signal)
    } catch (error) {
      signal?.throwIfAborted()
      return { outcome: error.message === RELOGIN ? "action_required" : "failed", message: failure(error), signIn: "kept" }
    }
  }

  async function action(getAuth, _provider, { id, signal } = {}) {
    const link = links.find(item => item.id === id)
    if (link) return { url: SITE + link.path }
    if (id === resetButton.id) {
      const auth = await getAuth()
      if (!auth?.metadata?.ziroSession) return { message: needBrowser }
      // A status button has no confirmation dialog. If eligibility changed,
      // let Magpie refresh the card before offering a specific pass to use.
      return withPanel(auth, signal, (_panel, me) => {
        const state = resetState(me)
        return { message: state.action ? state.message + "，请刷新账号后确认使用。" : state.message }
      })
    }
    if (!["checkin", "redeem-monthly", "redeem-bonus"].includes(id)) throw new PanelError("未知的 Ziro 操作。")
    const auth = await getAuth()
    const result = await reward(auth, id, signal)
    return { message: result.message }
  }

  return { chromeMethod, usage, action, checkin, failure }
}
