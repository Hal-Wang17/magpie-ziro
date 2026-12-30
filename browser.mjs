import { spawn } from "node:child_process"
import { once } from "node:events"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { PanelError, SITE, scopedCookies } from "./session.mjs"

const LOGIN_TIMEOUT_MS = 300_000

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

function connection(socket, stopped, signal) {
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
    signal.throwIfAborted()
    const id = ++serial
    const call = Promise.withResolvers()
    const limit = AbortSignal.any([signal, AbortSignal.timeout(5_000)])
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

// Keep the entire sign-in, including any interactive challenge, in a normal
// browser window. Only the later, local session reader uses DevTools.
export function loginArgs(directory, proxy) {
  return [
    "--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check",
    "--disable-background-mode", "--disable-sync", ...proxyArgs(proxy),
    // Keep Chrome's accessibility tree current when Magpie covers the window.
    ...(process.platform === "win32" ? [
      "--disable-features=CalculateNativeWinOcclusion", "--disable-backgrounding-occluded-windows",
    ] : []),
    "--new-window", SITE + "/login?next=%2Fconsole",
  ]
}

function launch(program, args, hidden) {
  const child = spawn(program, args, { shell: false, stdio: "ignore", windowsHide: hidden })
  const exited = new Promise(resolve => {
    child.once("exit", resolve)
    child.once("error", () => resolve(null))
  })
  return { child, exited }
}

// The public /console shell already has the dashboard title while it checks
// the account. Wait for a signed-in UI element in this Chrome process only.
function watchConsole(browser) {
  const powershell = join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe")
  const script = String.raw`
$ErrorActionPreference = 'Stop'
$chrome = Get-Process -Id ${browser.child.pid}
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$scope = [System.Windows.Automation.TreeScope]::Descendants
$document = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
$checkin = [System.Windows.Automation.PropertyCondition]::new(
  [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'checkin-btn')

function Test-ZiroConsole($handle) {
  $window = [System.Windows.Automation.AutomationElement]::FromHandle($handle)
  if ($window.Current.ProcessId -ne $chrome.Id) { return $false }
  $page = $window.FindFirst($scope, $document)
  if (!$page -or $page.Current.Name -ne '控制台 · Ziro') { return $false }
  $url = $page.GetCurrentPropertyValue([System.Windows.Automation.ValuePattern]::ValueProperty)
  if (($url -split '[?#]', 2)[0].TrimEnd('/') -cne '${SITE}/console') { return $false }
  $button = $page.FindFirst($scope, $checkin)
  if ($button -and $button.Current.Name -match '^(今日已签到|每日签到\s*\+|连签\d+天\s*\+)') { return $true }
  $text = $null
  if (!$page.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$text)) { return $false }
  return $null -ne $text.DocumentRange.FindText(' · 信任分 ', $false, $false)
}

$timer = [System.Diagnostics.Stopwatch]::StartNew()
while (!$chrome.HasExited -and $timer.ElapsedMilliseconds -lt ${LOGIN_TIMEOUT_MS}) {
  Start-Sleep -Milliseconds 700
  $chrome.Refresh()
  if ($chrome.MainWindowTitle -notlike '*控制台 · Ziro*') { continue }
  $handle = $chrome.MainWindowHandle
  try {
    if (!(Test-ZiroConsole $handle)) { continue }
    $chrome.Refresh()
    if ($chrome.MainWindowHandle -ne $handle -or $chrome.MainWindowTitle -notlike '*控制台 · Ziro*') { continue }
    if ($chrome.CloseMainWindow()) { break }
  } catch [System.Windows.Automation.ElementNotAvailableException] { continue }
}
`
  // An unavailable accessibility service leaves manual close as a fallback.
  let watcher
  try {
    watcher = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      windowsHide: true, stdio: "ignore",
    })
  } catch {
    return
  }
  watcher.on("error", () => {})
  browser.exited.then(() => {
    if (watcher.exitCode == null && watcher.pid) watcher.kill()
  })
}

async function blankPage(send, signal) {
  // Chrome may publish DevToolsActivePort before the initial tab exists.
  while (true) {
    const { targetInfos } = await send("Target.getTargets")
    const page = targetInfos.find(target => target.type === "page" && target.url === "about:blank")
    if (page) return page.targetId
    await delay(100, undefined, { signal })
  }
}

async function readSession(program, directory, signal) {
  signal.throwIfAborted()
  const reader = launch(program, [
    "--user-data-dir=" + directory, "--no-first-run", "--no-default-browser-check",
    "--headless=new", "--disable-background-networking", "--disable-background-mode", "--disable-sync",
    "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=0", "about:blank",
  ], true)
  const stopped = new AbortController()
  reader.exited.then(() => stopped.abort())
  const limit = AbortSignal.any([signal, stopped.signal, AbortSignal.timeout(15_000)])
  let socket
  try {
    await once(reader.child, "spawn")
    socket = new WebSocket(await endpoint(directory, limit))
    const send = connection(socket, stopped, limit)
    await once(socket, "open", { signal: limit })
    const targetId = await blankPage(send, limit)
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true })
    const { cookies } = await send("Network.getCookies", { urls: [SITE + "/api/me"] }, sessionId)
    limit.throwIfAborted()
    const cookie = scopedCookies(cookies)
    if (!cookie) throw new PanelError("关窗后未找到 Ziro 会话。请确认控制台已加载，且 Chrome 允许该网站保留 Cookie。")
    return cookie
  } finally {
    if (socket?.readyState === 1) {
      try { socket.send(JSON.stringify({ id: 0, method: "Browser.close" })) } catch {}
    }
    const force = setTimeout(() => reader.child.kill(), 3000)
    await reader.exited
    clearTimeout(force)
    socket?.close()
  }
}

export async function openChrome({ proxy, signal } = {}) {
  signal?.throwIfAborted()
  const program = chromePath()
  const directory = await mkdtemp(join(tmpdir(), "magpie-ziro-"))
  const cancel = new AbortController()
  const timeout = AbortSignal.timeout(LOGIN_TIMEOUT_MS)
  const stop = AbortSignal.any([cancel.signal, timeout, ...(signal ? [signal] : [])])
  let browser, reading, closing
  function close() {
    closing ??= (async () => {
      stop.removeEventListener("abort", close)
      cancel.abort()
      if (browser?.child.pid && browser.child.exitCode == null) browser.child.kill()
      await browser?.exited
      await reading?.catch(() => {})
      await rm(directory, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 }).catch(() => {})
    })()
    return closing
  }
  try {
    stop.throwIfAborted()
    browser = launch(program, loginArgs(directory, proxy), false)
    stop.addEventListener("abort", close, { once: true })
    await once(browser.child, "spawn")
    if (process.platform === "win32" && !stop.aborted) watchConsole(browser)
    return {
      close,
      async login(callbackSignal) {
        callbackSignal?.addEventListener("abort", close, { once: true })
        try {
          callbackSignal?.throwIfAborted()
          const code = await browser.exited
          stop.throwIfAborted()
          if (code !== 0) throw new PanelError("Chrome 异常退出，请重新登录并等待 Ziro 控制台加载。")
          reading ??= readSession(program, directory, stop)
          const cookie = await reading
          stop.throwIfAborted()
          return cookie
        } catch (error) {
          if (timeout.aborted) throw new PanelError("Ziro 登录超过 5 分钟，请重试。")
          if (stop.aborted || callbackSignal?.aborted) throw new PanelError("已取消 Ziro 登录。")
          if (error instanceof PanelError) throw error
          throw new PanelError("无法读取本次 Chrome 会话，请重新登录并等待 Ziro 控制台加载。")
        } finally {
          callbackSignal?.removeEventListener("abort", close)
        }
      },
    }
  } catch (error) {
    await close()
    if (error instanceof PanelError) throw error
    throw new PanelError("无法启动本次 Chrome 登录，请检查系统浏览器和代理设置。")
  }
}
