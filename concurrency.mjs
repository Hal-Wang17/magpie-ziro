import { createHash } from "node:crypto"

export function concurrency(value) {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

// Magpie's maxConcurrency is provider-wide. Keep the active count across
// loader rebuilds and session rotations, but independent for each account.
export function accountQueues(magpie) {
  const queues = new Map()
  return (auth, key) => {
    const user = auth.metadata?.ziroUserId
    const account = user ? "user:" + user : magpie?.account?.("ziro")
    const id = account || createHash("sha256").update(key).digest("hex")
    if (!queues.has(id)) queues.set(id, new AccountQueue())
    return queues.get(id)
  }
}

class AccountQueue {
  #limit = 4
  #active = 0
  #waiting = new Set()
  #checkAt = 0
  #probe

  update(value) {
    const limit = concurrency(value)
    if (!limit) return
    this.#limit = limit
    this.#checkAt = Date.now() + 60_000
    // A fresh card can supersede an earlier in-flight quota read.
    this.#probe?.abort()
    this.#probe = undefined
    this.#drain()
  }

  async #refresh(readLimit) {
    const probe = new AbortController()
    this.#probe = probe
    let limit
    try {
      limit = concurrency(await readLimit(AbortSignal.any([probe.signal, AbortSignal.timeout(4_000)])))
    } catch {
      // An unavailable quota endpoint must not block a model request.
    }
    if (this.#probe !== probe) return
    this.#probe = undefined
    if (limit) this.#limit = limit
    this.#checkAt = Date.now() + (limit ? 60_000 : 15_000)
    this.#drain()
  }

  #drain() {
    if (this.#probe) return
    for (const start of this.#waiting) {
      if (this.#active >= this.#limit) break
      this.#waiting.delete(start)
      this.#active++
      start()
    }
  }

  #acquire(signal) {
    return new Promise((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", cancel)
        resolve()
      }
      const cancel = () => {
        this.#waiting.delete(start)
        if (!this.#waiting.size) {
          this.#probe?.abort()
          this.#probe = undefined
        }
        reject(signal.reason)
      }
      signal?.addEventListener("abort", cancel, { once: true })
      this.#waiting.add(start)
      this.#drain()
    })
  }

  async run(readLimit, send, signal) {
    signal?.throwIfAborted()
    if (!this.#probe && Date.now() >= this.#checkAt) void this.#refresh(readLimit)
    await this.#acquire(signal)
    const release = () => {
      this.#active--
      this.#drain()
    }
    try {
      signal?.throwIfAborted()
      const response = await send()
      if (response.status === 429) this.#checkAt = 0
      if (!response.body) {
        release()
        return response
      }
      // Headers can arrive minutes before the final SSE event. Pipe with
      // backpressure and keep the slot until completion, failure or cancel.
      const { readable, writable } = new TransformStream()
      const result = new Response(readable, response)
      response.body.pipeTo(writable, { signal }).then(release, release)
      return result
    } catch (error) {
      release()
      throw error
    }
  }
}
