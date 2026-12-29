import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { PanelError, SITE, scopedCookies } from "./session.mjs"

function chromePath() {
  const env = process.env
  const paths = process.platform === "win32"
    ? [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
      .map(base => join(base, "Google/Chrome/Application/chrome.exe"))
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium", "/usr/bin/chromium-browser"]
  const program = env.ZIRO_CHROME || env.MAGPIE_BROWSER_PATH || paths.find(existsSync)
  if (!program || !isAbsolute(program) || !existsSync(program)) {
    throw new PanelError("找不到系统 Chrome，请安装 Chrome 或把 ZIRO_CHROME 设为浏览器程序的绝对路径。")
  }
  return program
}

export function proxyArgs(proxy) {
  if (proxy == null) return []
  if (proxy === "" || proxy === "direct") return ["--no-proxy-server"]
  let url
  try { url = new URL(proxy) } catch {}
  if (!url?.host || !["http:", "https:", "socks4:", "socks5:", "socks5h:"].includes(url.protocol)) {
    throw new PanelError("Chrome 不支持当前代理地址，请检查 Magpie 代理设置。")
  }
  const scheme = url.protocol === "socks5h:" ? "socks5:" : url.protocol
  return ["--proxy-server=" + scheme + "//" + url.host]
}

// DevToolsActivePort belongs to this freshly created profile. There is no
// discovery of, or attachment to, a browser that the user already had open.
async function endpoint(directory, signal) {
  while (!signal.aborted) {
    const info = await readFile(join(directory, "DevToolsActivePort"), "utf8").catch(() => "")
    const [port, path] = info.trim().split(/\r?\n/)
    if (/^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536 && /^\/devtools\/browser\/[a-f0-9-]+$/i.test(path)) {
      return "ws://127.0.0.1:" + port + path
    }
    await delay(100, undefined, { signal })
  }
  signal.throwIfAborted()
}

function connection(socket, stopped) {
  let serial = 0
  const waiting = new Map()
  const disconnected = () => stopped.abort(new PanelError("Chrome 登录窗口已关闭，请重新登录。"))
  socket.addEventListener("error", disconnected)
  socket.addEventListener("close", disconnected)
  socket.addEventListener("message", event => {
    let message
    try { message = JSON.parse(event.data) } catch { return }
    const call = waiting.get(message.id)
    if (!call) return
    if (message.error) call.reject(new PanelError("Chrome 登录页面已切换，请重试。"))
    else call.resolve(message.result)
  })
  return async (method, params = {}, sessionId) => {
    stopped.signal.throwIfAborted()
    const id = ++serial
    const call = Promise.withResolvers()
    const limit = AbortSignal.any([stopped.signal, AbortSignal.timeout(5_000)])
    const abort = () => call.reject(new PanelError("连接 Chrome 超时或窗口已关闭，请重新登录。"))
    limit.addEventListener("abort", abort, { once: true })
    waiting.set(id, call)
    try {
      socket.send(JSON.stringify({ id, method, params, sessionId }))
      return await call.promise
    } finally {
      waiting.delete(id)
      limit.removeEventListener("abort", abort)
    }
  }
}

async function waitForLogin(send, signal) {
  while (!signal.aborted) {
    const { targetInfos } = await send("Target.getTargets")
    const page = targetInfos.find(target => {
      if (target.type !== "page" || !target.url.startsWith(SITE + "/")) return false
      return ["/console", "/settings", "/card"].includes(new URL(target.url).pathname)
    })
    if (page) {
      const { sessionId } = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true })
      try {
        const { cookies } = await send("Network.getCookies", { urls: [SITE + "/api/me"] }, sessionId)
        const cookie = scopedCookies(cookies)
        if (cookie) return cookie
      } finally {
        await send("Target.detachFromTarget", { sessionId }).catch(() => {})
      }
    }
    await delay(800, undefined, { signal })
  }
  signal.throwIfAborted()
}

export async function openChrome({ proxy, signal } = {}) {
  signal?.throwIfAborted()
  const program = chromePath()
  const routing = proxyArgs(proxy)
  const directory = await mkdtemp(join(tmpdir(), "magpie-ziro-"))
  const stopped = new AbortController()
  const timeout = AbortSignal.timeout(300_000)
  const abort = AbortSignal.any([stopped.signal, timeout, ...(signal ? [signal] : [])])
  let child, socket, exited, closing
  function close() {
    closing ??= (async () => {
      abort.removeEventListener("abort", close)
      if (socket?.readyState === 1) {
        try { socket.send(JSON.stringify({ id: 0, method: "Browser.close" })) } catch {}
      }
      stopped.abort()
      if (child?.pid && child.exitCode == null) {
        const force = setTimeout(() => child.kill(), 3000)
        await exited
        clearTimeout(force)
      }
      socket?.close()
      await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {})
    })()
    return closing
  }
  try {
    abort.throwIfAborted()
    child = spawn(program, [
      "--user-data-dir=" + directory, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0",
      "--no-first-run", "--no-default-browser-check", "--disable-background-mode", "--disable-sync",
      ...routing, "--new-window", SITE + "/login?next=%2Fconsole",
    ], { shell: false, stdio: "ignore", windowsHide: false })
    exited = new Promise(resolve => {
      child.once("exit", () => { resolve(); stopped.abort() })
      child.once("error", () => { resolve(); stopped.abort() })
    })
    abort.addEventListener("abort", close, { once: true })
    await once(child, "spawn")
    const startup = AbortSignal.any([abort, AbortSignal.timeout(15_000)])
    socket = new WebSocket(await endpoint(directory, startup))
    const send = connection(socket, stopped)
    await once(socket, "open", { signal: startup })
    return {
      close,
      async login(callbackSignal) {
        const stop = callbackSignal ? AbortSignal.any([abort, callbackSignal]) : abort
        try {
          return await waitForLogin(send, stop)
        } catch (error) {
          if (timeout.aborted) throw new PanelError("Ziro 登录超过 5 分钟，请重试。")
          if (error instanceof PanelError) throw error
          throw new PanelError("已取消 Ziro 登录或 Chrome 窗口已关闭。")
        }
      },
    }
  } catch (error) {
    await close()
    if (error instanceof PanelError) throw error
    throw new PanelError("无法启动本次 Chrome 登录，请检查系统浏览器和代理设置。")
  }
}
