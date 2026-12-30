import { PanelError } from "./session.mjs"

const format = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 })
const number = value => typeof value === "number" && Number.isFinite(value) ? format.format(value) : "—"
const text = value => typeof value === "string" ? value.trim().replace(/[\r\n\t]/g, " ").slice(0, 64) : ""
const row = (name, display) => ({ name, display, aside: true })
const percent = value => Number.isFinite(value) ? number(value) + "%" : "—"
const rate = value => percent(value <= 1 && Number.isFinite(value) ? value * 100 : value)
const pair = (a, b) => number(a) + "/" + number(b)

export const resetButton = { id: "reset-status", label: "重置卡" }

export function resetState(me) {
  const cards = me.resetCards
  const blocked = message => ({ message })
  if (!cards) return blocked("暂未获取重置卡状态")
  if (cards.riskBlocked) return blocked("账号暂时无法核销")
  const monthly = cards.monthlyUnlocked === true && cards.monthlyRemaining > 0
  if (!monthly && !(cards.bonusRemaining > 0)) {
    if (!cards.monthlyUnlocked && cards.monthlyRemaining > 0) {
      return blocked("达到 L2 或完成有效编码 " + pair(cards.codingDeliveries, cards.unlockTarget) + " 轮后解锁")
    }
    return blocked("暂无可用卡 · " + (text(cards.nextResetDate) || "下月") + " 刷新")
  }
  const balance = cards.currentQuotaAvailable ?? me.user.quotaAvailable
  const threshold = cards.maxQuotaForRedeem ?? 50
  if (!Number.isFinite(balance) || !Number.isFinite(threshold) || balance >= threshold ||
      me.user.quotaAvailable >= threshold || cards.quotaEligible === false) {
    return blocked("可用额度低于 " + number(threshold) + " 时可核销")
  }
  if (cards.cooldownRemainingSec > 0) return blocked("冷却剩余 " + number(cards.cooldownRemainingSec) + " 秒")
  if (cards.canRedeemNow !== true || cards.usableRemaining === 0) return blocked("当前暂不可核销")
  const label = monthly ? "月卡" : "永久赠卡"
  const credit = cards.quotaPerCard ?? 404
  const id = monthly ? "redeem-monthly" : "redeem-bonus"
  return {
    message: "可使用" + label + "补充 " + number(credit) + " 额度",
    action: { id, label: resetButton.label, confirm: "确认使用 1 张" + label + "，补充 " + number(credit) + " 额度？" },
  }
}

function growthRows(me) {
  const { growth, quality, bounty } = me
  const rows = []
  if (growth) {
    const progress = growth.nextFloor ? pair(growth.score, growth.nextFloor) : number(growth.score)
    rows.push(row("信任分", progress + " · 今日 " + pair(growth.todayEarned, growth.dailyCap)))
    if (growth.level === 1 && growth.activeDeliveryDays < growth.l2MinActiveDays) {
      rows.push(row("升至 L2", "有效交付 " + pair(growth.activeDeliveryDays, growth.l2MinActiveDays) + " 天 · 还差 " + number(growth.remaining) + " 分"))
    }
  }
  if (quality) {
    const next = quality.nextMilestone
    const goal = next ? " · " + text(next.code) + " 目标 " + number(next.threshold) + " 分" : ""
    rows.push(row("本周质量分", number(quality.weekScore) + goal))
    rows.push(row("本周交付", number(quality.weekDelivered) + " 次 · " + number(quality.weekSessions) + " 个会话"))
  }
  if (bounty) rows.push(row("长上下文悬赏", "128K " + pair(bounty.deepSessions, bounty.deepTarget) + " · 256K " + pair(bounty.ultraSessions, bounty.ultraTarget)))
  return rows
}

function usageRows(summary) {
  const totals = summary?.totals
  if (!totals) return [row("近 24h 用量", "暂时无法读取")]
  const rows = [row("近 24h 请求", number(totals.requests) + " 次 · 消耗 " + number(totals.chargedQuota) + " 额度")]
  if (totals.requests > 0) {
    rows.push(row("近 24h Token", "输入 " + number(totals.promptTokens) + " · 输出 " + number(totals.outputTokens) + " · 缓存 " + percent(totals.cacheRate)))
    const first = summary.percentiles?.p50?.ttft
    rows.push(row("近 24h 质量", "成功率 " + percent(totals.okRate) + (Number.isFinite(first) ? " · 首字 P50 " + number(first) + " ms" : "")))
  }
  return rows
}

function cardRows(card) {
  if (!card) return [row("开发者名片", "暂时无法读取")]
  const profile = card.profile ?? {}
  const identity = [text(profile.roleTitle) || text(card.title), text(card.guildName), text(card.activePerkLabel)].filter(Boolean)
  const rank = card.seasonRank ? "#" + number(card.seasonRank) + "/" + number(card.seasonTotalUsers) : "未上榜"
  const rows = [row("开发者名片", identity.join(" · ") || "@" + text(card.username))]
  const project = profile.showProject && text(profile.projectName)
  const stack = profile.showStack && Array.isArray(profile.stack) && profile.stack.map(text).filter(Boolean).join("、")
  if (project || stack) rows.push(row("项目与工具", [project, stack].filter(Boolean).join(" · ")))
  rows.push(
    row(text(card.season?.name) || "赛季排名", rank + " · " + number(card.seasonScore) + " 分 · 贡献 " + percent(card.contributionPct)),
    row("工程能力", "工具率 " + rate(card.toolRate) + " · 缓存 " + rate(card.cacheRate) + " " + text(card.cacheGrade)),
    row("会话深度", "峰值 " + number(card.peakContext) + " Token · 最长 " + number(card.longestSessionTurns) + " 轮"),
    row("硬核连击", number(card.hardcoreStreakDays) + " 天 · " + number(card.hardcoreMultiplier) + "×"),
  )
  return rows
}

export function dashboard(me, card, summary, links) {
  const { user, checkin, concurrency, resetCards, benefits } = me
  const balance = user.quotaAvailable ?? user.quota
  if (!Number.isFinite(balance)) throw new PanelError("Ziro 控制台未返回有效余额。")
  const windows = [{ name: "可用额度", balance, unit: "额度" }]
  const actions = []
  if (checkin) {
    const state = checkin.checkedInToday ? "今日已签到" : "今日可领 +" + number(checkin.reward)
    windows.push(row("每日签到", state + " · 连续 " + number(checkin.streak) + " 天"))
    if (checkin.checkedInToday === false) actions.push({ id: "checkin", label: "立即签到" })
  }
  const reset = resetState(me)
  if (resetCards) {
    windows.push(row("404 重置卡", "月卡剩余 " + pair(resetCards.monthlyRemaining, resetCards.monthlyLimit) + " · 永久赠卡 " + number(resetCards.bonusRemaining) + " 张"))
    windows.push(row("重置卡条件", reset.message))
  }
  actions.push(reset.action ?? resetButton, ...links)
  const limit = concurrency?.limit ?? benefits?.effectiveConcurrency
  const active = concurrency?.active
  if (limit != null) {
    const discount = benefits?.effectiveDiscount != null ? " · 消耗 " + number(benefits.effectiveDiscount) + "×" : ""
    windows.push(row("账号并发", "占用 " + pair(active, limit) + " 路" + discount))
  }
  windows.push(...growthRows(me), ...usageRows(summary), ...cardRows(card))
  return {
    kind: "balance", user: text(user.username), plan: "Ziro · L" + user.level,
    balance: String(balance) + " 额度", windows, actions,
  }
}
