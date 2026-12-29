import { spawn } from "node:child_process"
import { join } from "node:path"

export const SITE = "https://ziro.bot.cd"
export const RELOGIN = "Ziro 网页会话已失效，请在该账号上重新选择系统 Chrome 登录。"
export class PanelError extends Error {}

// The session stays in this account's metadata. Only encrypted data crosses the
// persistence boundary on Windows. The PowerShell command contains no secrets.
function dpapi(operation, data) {
  const program = join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe")
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser",
    "$out = [System.Security.Cryptography.ProtectedData]::" + operation + "($bytes, $null, $scope)",
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("\n")
  return new Promise((resolve, reject) => {
    const child = spawn(program, ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, stdio: ["pipe", "pipe", "ignore"], timeout: 10_000,
    })
    const fail = () => reject(new PanelError("Windows 无法处理 Ziro 网页会话，请在原系统用户下重新登录。"))
    let output = ""
    child.on("error", fail)
    child.stdin.on("error", fail)
    child.stdout.on("data", chunk => { output += chunk.toString("ascii") })
    child.once("close", code => {
      if (code === 0 && /^[A-Za-z0-9+/]+=*$/.test(output)) resolve(output)
      else fail()
    })
    child.stdin.end(data)
  })
}

export async function sealSession(cookie) {
  if (process.platform !== "win32") return { storage: "host", value: cookie }
  const value = await dpapi("Protect", Buffer.from(cookie, "utf8").toString("base64"))
  return { storage: "dpapi", value }
}

export async function openSession(session) {
  if (!session?.value) throw new PanelError(RELOGIN)
  if (session.storage === "host" && process.platform !== "win32") return session.value
  if (session.storage !== "dpapi" || process.platform !== "win32") throw new PanelError(RELOGIN)
  const decoded = await dpapi("Unprotect", session.value)
  return Buffer.from(decoded, "base64").toString("utf8")
}

function validPair(name, value) {
  return /^[a-zA-Z0-9_.-]+$/.test(name) && /^[\x21-\x3a\x3c-\x7e]+$/.test(value)
}

export function scopedCookies(cookies) {
  const pairs = []
  for (const cookie of cookies) {
    if (cookie.domain?.replace(/^\./, "") !== "ziro.bot.cd") continue
    if (!validPair(cookie.name, cookie.value)) continue
    if (cookie.expires > 0 && cookie.expires * 1000 <= Date.now()) continue
    pairs.push(cookie.name + "=" + cookie.value)
  }
  return pairs.join("; ")
}

function rotate(cookie, headers) {
  const updates = headers.getSetCookie?.() ?? []
  if (!updates.length) return cookie
  const values = new Map(cookie.split("; ").map(pair => {
    const i = pair.indexOf("=")
    return [pair.slice(0, i), pair.slice(i + 1)]
  }))
  for (const update of updates) {
    const [pair, ...attributes] = update.split(/;\s*/)
    const i = pair.indexOf("=")
    if (i < 1) continue
    const name = pair.slice(0, i)
    const value = pair.slice(i + 1)
    if (!values.has(name)) continue
    if (!value || attributes.some(attr => /^max-age\s*=\s*(0|-\d+)$/i.test(attr))) values.delete(name)
    else if (validPair(name, value)) values.set(name, value)
  }
  return [...values].map(([name, value]) => name + "=" + value).join("; ")
}

// Only these first-party routes can receive website cookies. Inference uses a
// separate transport and cannot supply a dashboard URL, body or headers.
const endpoints = {
  me: "/api/me", keys: "/api/keys", card: "/api/me/card", summary: "/api/usage/summary?hours=24",
  create: "/api/keys", checkin: "/api/checkin", redeem: "/api/me/reset-cards/redeem",
}

export function panelClient(fetchImpl, initialCookie, signal) {
  let cookie = initialCookie
  async function request(action) {
    if (!cookie || /[\r\n]/.test(cookie)) throw new PanelError(RELOGIN)
    const path = endpoints[action]
    if (typeof path !== "string") throw new PanelError("未知的 Ziro 面板操作。")
    const write = ["create", "checkin", "redeem"].includes(action)
    const headers = {
      accept: "application/json", cookie, origin: SITE,
      referer: SITE + (action === "create" || action === "keys" ? "/settings" : "/console"),
    }
    if (write) headers["content-type"] = "application/json"
    const timeout = AbortSignal.timeout(10_000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response, payload
    try {
      stop.throwIfAborted()
      response = await fetchImpl(SITE + path, {
        method: write ? "POST" : "GET", headers, signal: stop, redirect: "manual",
        body: write ? JSON.stringify(action === "create" ? { name: "Magpie" } : {}) : undefined,
      })
      if (response.status === 401 || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel()
        throw new PanelError(RELOGIN)
      }
      payload = await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof PanelError) throw error
      if (write) throw new PanelError("操作结果尚未确认，请刷新 Ziro 控制台核对后再试。")
      throw new PanelError("暂时无法读取 Ziro 控制台，请检查网络和网页登录状态。")
    }
    if (!response.ok || !payload || payload.ok === false || payload.error) {
      if (response.status === 403) throw new PanelError("Ziro 拒绝此操作，请在官网检查账号状态及授权。")
      if (response.status === 429) throw new PanelError("Ziro 正在限流，请稍后刷新。")
      throw new PanelError("Ziro 未接受此操作（HTTP " + response.status + "），请刷新后查看当前状态。")
    }
    cookie = rotate(cookie, response.headers)
    return payload
  }
  return {
    request,
    get cookie() { return cookie },
    async account(expected) {
      const me = await request("me")
      if (!me.user?.id) throw new PanelError(RELOGIN)
      if (expected && String(me.user.id) !== String(expected)) {
        throw new PanelError("Ziro 网页账号与已绑定账号不一致，请重新登录。")
      }
      return me
    },
  }
}
