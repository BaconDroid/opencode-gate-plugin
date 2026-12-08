/**
 * opencode-gate-plugin
 *
 * Client-side concurrency gate for OpenCode providers that cap in-flight
 * requests per API key or per account.
 *
 * Why this exists:
 *   Subscription-backed inference endpoints cap how many requests may be in
 *   flight at once, and reject the excess immediately. AIReiter's Coding Plan,
 *   for example, allows 2 concurrent requests per API key and answers with
 *   HTTP 429 `{"error":{"message":"Too many concurrent requests, at most 2 in
 *   flight."}}`. The cap belongs to the key, not to a model, so it is shared by
 *   every model behind that key, by every provider definition that uses it,
 *   by every session, and by every OpenCode process on the host.
 *
 *   No configuration expresses this. oh-my-opencode-slim's
 *   `backgroundJobs.concurrency.providerConcurrency` is keyed by provider id,
 *   so it cannot express "one budget shared by two provider ids", and it
 *   throttles background task admission rather than outbound requests. The
 *   limit has to be enforced at the HTTP layer.
 *
 * How it works:
 *   - `http.request` acquires a slot before the request leaves. The hook is
 *     awaited, so a request that finds the provider saturated waits here
 *     instead of being rejected upstream.
 *   - The slot is held until the response body finishes streaming, because the
 *     provider counts a request as in flight for the whole generation, not
 *     just until the headers arrive.
 *   - Slots are coordinated across processes through lock directories, because
 *     the limit belongs to the key rather than to one OpenCode process.
 *   - Each provider gets its own limit. Providers that share an API key are
 *     declared as members of one group, and the group draws from a single
 *     budget.
 *   - A concurrency rejection that still gets through is retried on the same
 *     model, so a fallback chain is not spent on a condition that waiting
 *     resolves.
 */

import { mkdirSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync, appendFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

import * as Routing from "./src/routing.js"

const DEFAULTS = {
  /**
   * Provider id -> limit.
   *
   *   "aireiter":           { "concurrency": 2, "group": "aireiter-plan" }
   *   "aireiter-anthropic": { "concurrency": 2, "group": "aireiter-plan" }
   *   "opencode-go":        { "concurrency": 4 }
   *
   * `concurrency` is the number of requests that may be in flight for that
   * provider. `group` names the budget the provider draws from; providers that
   * share an API key must share a group, because the provider counts them
   * together. A provider without an entry is not gated.
   *
   * An entry may also override `acquireTimeoutMs` and `responseTimeoutMs` for
   * that provider. A provider that answers slowly gets a longer response
   * timeout without loosening the watchdog for everyone, and a provider with a
   * single slot gets a longer wait than the acquisition timeout that keeps a
   * busy pool responsive. A provider left as a bare number has no overrides.
   */
  providers: {},
  /**
   * A file holding the provider limits, in the same shape as `providers`.
   *
   * The file exists because OpenCode replaces the whole `plugins` array with
   * the one from the highest-priority configuration document. A deployment
   * that overlays the general configuration cannot add a plugin entry, and
   * cannot change the options of one either, so the provider-specific limits
   * have to live in a file the plugin reads.
   *
   * Entries in the file override the inline ones, because the file is the
   * deployment-specific one.
   */
  providersFile: undefined,
  /** Give up waiting for a slot after this many milliseconds. */
  acquireTimeoutMs: 120000,
  /** How often a waiting request re-checks for a free slot. */
  pollIntervalMs: 100,
  /**
   * Longest a response may take to arrive. A request whose response never
   * arrives keeps its slot until this watchdog fires, so it is kept close to
   * the provider's own request timeout rather than to the length of a
   * generation.
   */
  responseTimeoutMs: 300000,
  /**
   * Longest a single request may hold a slot. It bounds the case where the
   * response arrived but its body was never consumed.
   */
  maxHoldMs: 10 * 60 * 1000,
  /**
   * Directory holding the cross-process slot locks. It must be on a filesystem
   * shared by every OpenCode instance that uses the same key.
   */
  lockDir: join(homedir(), ".local/state/opencode/opencode-gate-plugin"),
  /**
   * Record what the gate does, in `gate.log` inside `lockDir`. The OpenCode
   * server's stderr is not captured anywhere durable, so the log file is the
   * only way to see that the gate engaged.
   *
   * On by default only for the default `lockDir`. Any other directory belongs
   * to a test or to a second instance, whose records must not land in the live
   * log; such a deployment logs when it asks to.
   */
  log: true,
  /**
   * Retry a request the provider rejected for concurrency on the same model,
   * instead of letting the session's fallback chain advance. The chain is meant
   * for providers that are actually broken; a saturated provider recovers by
   * waiting.
   */
  holdModelOnConcurrencyError: true,
  /**
   * How long to wait before retrying a request the provider rejected for
   * concurrency. The provider's `Retry-After` wins when it asks for longer.
   */
  concurrencyRetryDelayMs: 2000,
  /**
   * How many concurrency rejections in a row the gate answers with a retry for
   * one session and budget group before it stops holding.
   *
   * oh-my-opencode-slim absorbs the host's retries and only advances the
   * agent's chain once the retry hook stops answering for the same model, so an
   * unconditional hold turns a long saturation into no progress at all: the
   * request waits for a slot, times out, is rejected, and is held on the same
   * model again. Past the cap the hook leaves the decision to the host, which
   * is what lets the chain move to a provider that can answer.
   */
  maxConcurrencyHolds: 3,
  /**
   * Keep a slot for the provider's `Retry-After` after its response has ended,
   * instead of freeing it the moment the body closes. A provider that still
   * counts the finished request as in flight for a moment would otherwise
   * reject the next waiter that is admitted into the slot. The hold is capped
   * at `MAX_RETRY_AFTER_HOLD_MS` and is always ended by `maxHoldMs`.
   *
   * Off by default: a slot that is free the instant the body ends is correct
   * for every provider observed so far, and holding it costs throughput.
   */
  holdReleaseForRetryAfter: false,
  /**
   * Keep a slot for this many milliseconds after its response ends, whatever
   * the status and whether or not the response carries `Retry-After`. A
   * provider that counts a finished request as in flight for a fixed grace
   * period rejects the next waiter admitted the instant the body closes, and
   * says so nowhere: this is the time-based stand-in for that silence.
   *
   * 0 (the default) releases the moment the body ends. A per-provider entry
   * overrides this value, so only a provider observed to behave this way pays
   * the hold.
   */
  holdReleaseMs: 0,
  /**
   * Route a request to the next model in the agent's chain when the provider
   * of the current model is saturated, instead of waiting for a slot. When the
   * provider frees up, the next request goes back to the head of the chain.
   *
   * The chain comes from oh-my-opencode-slim's configuration, so
   * `configPath` points at that file and `preset` names the preset to read.
   */
  routing: {
    enabled: false,
    /**
     * How long a provider stays skipped after an exhausted allowance, when the
     * provider does not say when it resets.
     */
    exhaustedTtlMs: 30 * 60 * 1000,
    configPath: join(homedir(), ".config/opencode/oh-my-opencode-slim.json"),
    preset: undefined,
    /**
     * A model to fall back on when every model in the agent's chain is busy
     * or exhausted. A local model has no quota and no account, so it is the
     * last resort. It is appended to the chain rather than inserted, because
     * it is the least preferred of them.
     *
     * The provider must also appear in `providers`, otherwise the gate does
     * not know how many of its requests may be in flight.
     */
    localFallback: undefined,
  },
}

function resolveOptions(raw) {
  let options = { ...DEFAULTS, ...(raw ?? {}) }
  // Whether `log` was asked for has to be known before the default is settled:
  // the merged object cannot tell an explicit `true` from the default one.
  let logExplicit = Boolean(raw && typeof raw === "object" && raw.log !== undefined)
  if (!options.providers || typeof options.providers !== "object") options.providers = {}
  if (typeof options.providersFile === "string" && options.providersFile.length > 0) {
    try {
      const parsed = JSON.parse(readFileSync(options.providersFile, "utf8"))
      // The file holds the same options as the inline map, so a deployment can
      // override any of them without touching the plugin entry.
      const fromFile = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
      if (fromFile.log !== undefined) logExplicit = true
      options = { ...options, ...fromFile }
      // The inline providers stay as the fallback for anything the file leaves out.
      options.providers = { ...options.providers, ...(fromFile.providers ?? {}) }
    } catch (error) {
      // A missing or unreadable file leaves the inline options in place.
      console.error(`[opencode-gate-plugin] could not read ${options.providersFile}: ${error?.message ?? error}`)
    }
  }
  if (!Number.isFinite(options.acquireTimeoutMs) || options.acquireTimeoutMs < 0)
    options.acquireTimeoutMs = DEFAULTS.acquireTimeoutMs
  if (!Number.isFinite(options.pollIntervalMs) || options.pollIntervalMs <= 0)
    options.pollIntervalMs = DEFAULTS.pollIntervalMs
  if (!Number.isFinite(options.responseTimeoutMs) || options.responseTimeoutMs <= 0)
    options.responseTimeoutMs = DEFAULTS.responseTimeoutMs
  if (!Number.isFinite(options.maxHoldMs) || options.maxHoldMs <= 0) options.maxHoldMs = DEFAULTS.maxHoldMs
  if (!Number.isFinite(options.concurrencyRetryDelayMs) || options.concurrencyRetryDelayMs < 0)
    options.concurrencyRetryDelayMs = DEFAULTS.concurrencyRetryDelayMs
  if (!Number.isFinite(options.maxConcurrencyHolds) || options.maxConcurrencyHolds < 0)
    options.maxConcurrencyHolds = DEFAULTS.maxConcurrencyHolds
  options.holdReleaseForRetryAfter = options.holdReleaseForRetryAfter === true
  if (!Number.isFinite(options.holdReleaseMs) || options.holdReleaseMs < 0)
    options.holdReleaseMs = DEFAULTS.holdReleaseMs
  if (typeof options.lockDir !== "string" || options.lockDir.length === 0) options.lockDir = DEFAULTS.lockDir
  // The log follows the lock directory, so a deployment that moves its locks
  // keeps its log. It is on by default only for the deployment's own directory:
  // a throwaway directory belongs to a test run, whose lines must not land in
  // the live log, and such a run logs when it asks to.
  if (!logExplicit) options.log = options.lockDir === DEFAULTS.lockDir
  if (typeof options.logFile !== "string" || options.logFile.length === 0)
    options.logFile = join(options.lockDir, "gate.log")
  if (!options.routing || typeof options.routing !== "object") options.routing = {}
  options.routing = { ...DEFAULTS.routing, ...options.routing }
  if (typeof options.routing.configPath !== "string" || options.routing.configPath.length === 0)
    options.routing.configPath = DEFAULTS.routing.configPath
  options.routing.enabled = options.routing.enabled === true
  return options
}

/** Writes a line to the gate log. Failures are silent: logging must never break a request. */
function writeLog(path, message) {
  try {
    mkdirSync(join(path, ".."), { recursive: true })
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`)
  } catch {
    // The log is diagnostic only.
  }
}

/**
 * Longest a slot is held for a provider's `Retry-After`. The header is
 * provider-controlled, so an absurd value must not keep a slot out of rotation
 * for long.
 */
const MAX_RETRY_AFTER_HOLD_MS = 60 * 1000

/**
 * Reads a `Retry-After` header value as milliseconds from now.
 *
 * The value is either a count of seconds or an HTTP date. A value that is
 * neither, or that asks for no wait, yields `undefined`, so the caller frees the
 * slot as it would without the header.
 */
function parseRetryAfterMs(value, now = Date.now()) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim()
  if (/^\d+$/.test(text)) {
    const ms = Number(text) * 1000
    return ms > 0 ? ms : undefined
  }
  const date = Date.parse(text)
  if (!Number.isFinite(date)) return undefined
  const ms = date - now
  return ms > 0 ? ms : undefined
}

/**
 * Recognises a provider answer that says "too many requests in flight".
 *
 * OpenCode already separates a throttle from a quota exhaustion before it
 * builds the session error, and reports the difference as the error type, so a
 * quota is rejected on its type alone. The status is not enough on its own:
 * OpenCode Go answers429, but OpenDesign answers **400** with
 * `tier_limit_exceeded`, so the words decide whenever there are any - and a
 * status of429 with no body at all is taken as a throttle.
 */
const CONCURRENCY_SIGNAL =
  /too many concurrent|concurren(?:t|cy)|at most \d+ in flight|maximum .* in flight|reduce concurrency|high concurrency|tier_limit_exceeded/i

function isConcurrencyRejection(error) {
  // A quota rejection is not a concurrency problem, whatever its wording.
  if (error?.type === "provider.quota") return false
  const text = `${error?.message ?? ""} ${error?.response?.body ?? ""}`
  if (!text.trim()) return error?.status === 429
  return CONCURRENCY_SIGNAL.test(text)
}

/**
 * A slot shared by every OpenCode instance that can see `lockDir`.
 *
 * Each slot is a directory created with `mkdir`, which is atomic and fails when
 * the path already exists, so the filesystem acts as the mutex. A slot whose
 * owner died is reaped after `staleMs` so a crash cannot wedge the gate.
 */
class SharedSlots {
  constructor(dir, limit, staleMs) {
    this.dir = dir
    this.limit = limit
    this.staleMs = staleMs
  }

  #slotPath(index) {
    return join(this.dir, `slot-${index}`)
  }

  #reapStale() {
    let entries
    try {
      entries = readdirSync(this.dir)
    } catch {
      return
    }
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.startsWith("slot-")) continue
      const path = join(this.dir, entry)
      try {
        const stat = statSync(path)
        if (now - stat.mtimeMs <= this.staleMs) continue
        // The owner may have released and re-taken the slot between the stat
        // and the removal. Re-read the timestamp and only remove what is
        // still the same, stale directory.
        const again = statSync(path)
        if (again.mtimeMs !== stat.mtimeMs) continue
        rmSync(path, { recursive: true, force: true })
      } catch {
        // The slot was released while it was being inspected.
      }
    }
  }

  /**
   * Returns the index of the acquired slot, or undefined when none is free.
   *
   * `owner` is written into the slot, so an operator can see which session
   * holds it without reading this process's memory.
   */
  tryAcquire(owner) {
    try {
      mkdirSync(this.dir, { recursive: true })
    } catch (error) {
      // An unusable lock directory is not the same as a busy provider, and
      // silently treating it as one would stall every request.
      if (error?.code === "EEXIST") return undefined
      throw error
    }
    this.#reapStale()
    for (let index = 0; index < this.limit; index++) {
      const path = this.#slotPath(index)
      try {
        mkdirSync(path)
        try {
          writeFileSync(
            join(path, "owner"),
            JSON.stringify({ pid: process.pid, ...(owner ?? {}), since: Date.now() }),
          )
        } catch {
          // The lock itself is what matters; the owner file is diagnostic only.
        }
        return index
      } catch (error) {
        // EEXIST means the slot is taken by someone else.
        if (error?.code !== "EEXIST") return undefined
      }
    }
    return undefined
  }

  release(index) {
    try {
      rmSync(this.#slotPath(index), { recursive: true, force: true })
    } catch {
      // A reaped slot is already gone.
    }
  }
}

const MAX_TIMEOUT = 2_147_483_647

/**
 * The budget a provider draws from. Combines a process-local counter, so
 * waiters inside one OpenCode instance are served in arrival order, with
 * shared slots, so instances that share an API key cannot each take the whole
 * budget. Only the head of the local queue touches the shared slots, so a
 * later arrival cannot be admitted while an earlier one is still waiting.
 */
class Budget {
  #queue = []
  #head = 0
  #pollTimer = undefined
  #pollIntervalMs = 0

  constructor(limit, shared, maxHoldMs) {
    this.limit = limit
    this.shared = shared
    this.maxHoldMs = maxHoldMs
    this.local = 0
  }

  get saturated() {
    return this.limit > 0 && this.local >= this.limit
  }

  /**
   * Resolves with a release function, or with `undefined` when the wait timed
   * out. A timeout sends the request ungated rather than failing it: the
   * provider's own rejection is more informative than a local error, and the
   * timeout is logged so the bypass is never silent.
   */
  async acquire(timeoutMs, pollIntervalMs, owner) {
    if (this.limit <= 0) return () => {}
    this.#pollIntervalMs = pollIntervalMs
    const deadline = Date.now() + timeoutMs
    return new Promise((resolve, reject) => {
      const entry = { owner, done: false, timer: undefined, resolve, reject }
      entry.finish = (value, dequeued = false) => {
        if (entry.done) return
        entry.done = true
        if (entry.timer) clearTimeout(entry.timer)
        if (!dequeued) {
          const at = this.#queue.indexOf(entry, this.#head)
          if (at !== -1) this.#queue.splice(at, 1)
        }
        this.#dropPollTimerWhenIdle()
        resolve(value)
      }
      entry.fail = (error) => {
        if (entry.done) return
        entry.done = true
        if (entry.timer) clearTimeout(entry.timer)
        const at = this.#queue.indexOf(entry, this.#head)
        if (at !== -1) this.#queue.splice(at, 1)
        this.#dropPollTimerWhenIdle()
        reject(error)
      }
      // setTimeout clamps a delay above 2^31-1 ms to 1 ms, which would fire an
      // oversized acquire timeout at once; arm in bounded increments instead.
      const arm = () => {
        const remaining = deadline - Date.now()
        entry.timer = setTimeout(() => {
          if (Date.now() < deadline) {
            arm()
            return
          }
          entry.finish(undefined)
          this.#pump()
        }, Math.min(Math.max(remaining, 0), MAX_TIMEOUT))
      }
      // The timeout must stay ref'd: an unref'd timer lets the event loop drain
      // mid-wait, which cancels the acquire and silently sends the request
      // ungated (the suite caught this as ERR_TEST_FAILURE).
      arm()
      this.#queue.push(entry)
      try {
        this.#pump()
      } catch (error) {
        entry.fail(error)
      }
    })
  }

  /**
   * Admits waiters in arrival order while slots are available. The head alone
   * asks the shared slots for admission, so ordering holds across waiters in
   * this process; when the shared slots say no, the head keeps its place and
   * retries on the poll interval while every later waiter stays queued. A lock
   * error fails exactly one waiter through the hook's "gate unavailable" path
   * instead of escaping a timer callback.
   */
  #pump() {
    while (this.local < this.limit) {
      const head = this.#queue[this.#head]
      if (!head) {
        this.#dropPollTimerWhenIdle()
        return
      }
      let slot
      try {
        slot = this.shared ? this.shared.tryAcquire(head.owner) : this.local
      } catch (error) {
        head.fail(error)
        continue
      }
      if (slot === undefined) {
        if (!this.#pollTimer) {
          this.#pollTimer = setTimeout(() => {
            this.#pollTimer = undefined
            this.#pump()
          }, Math.min(this.#pollIntervalMs, MAX_TIMEOUT))
        }
        return
      }
      this.local++
      const release = this.#lease(slot)
      this.#dequeue()
      head.finish(release, true)
    }
  }

  /**
   * A poll timer exists so a saturated provider is retried while someone still
   * waits. With no waiter left it would keep the process alive for up to
   * `pollIntervalMs`, so it is cancelled as soon as the queue empties, however
   * the last waiter left.
   */
  #dropPollTimerWhenIdle() {
    if (this.#head < this.#queue.length) return
    if (!this.#pollTimer) return
    clearTimeout(this.#pollTimer)
    this.#pollTimer = undefined
  }

  #dequeue() {
    this.#queue[this.#head] = undefined
    this.#head++
    if (this.#head === this.#queue.length) {
      this.#queue.length = 0
      this.#head = 0
    } else if (this.#head > 32 && this.#head * 2 >= this.#queue.length) {
      this.#queue.splice(0, this.#head)
      this.#head = 0
    }
  }

  #lease(slot) {
    let released = false
    let timer
    const release = () => {
      if (released) return
      released = true
      if (timer) clearTimeout(timer)
      if (this.shared) this.shared.release(slot)
      this.local--
      this.#pump()
    }
    // A response body that is never drained would hold the slot forever, so the
    // lease is force released once it outlives any plausible request.
    timer = setTimeout(release, this.maxHoldMs)
    if (typeof timer.unref === "function") timer.unref()
    return release
  }
}

/**
 * Reads a body into memory so it can be inspected, and hands back a reader for
 * the same bytes. Cloning a response would lock the stream it was taken from,
 * so the bytes are buffered instead.
 */
async function bufferBody(body) {
  const reader = body.getReader()
  const chunks = []
  let text = ""
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      // Only the beginning of the body is needed to classify the failure.
      if (text.length < 2048) text += new TextDecoder().decode(value, { stream: true })
    }
  } catch {
    // A body that cannot be read leaves the classification to the status code.
  }
  return { reader: readerFromChunks(chunks), text }
}

/** Replays buffered chunks as a readable stream. */
function readerFromChunks(chunks) {
  const iterator = chunks[Symbol.iterator]()
  return {
    async read() {
      const next = iterator.next()
      if (next.done) return { done: true, value: undefined }
      return { done: false, value: next.value }
    },
    async cancel(reason) {
      await iterator.return?.(reason)
    },
  }
}

export default {
  id: "opencode-gate-plugin",
  async setup(ctx) {
    const options = resolveOptions(ctx.options)
    const budgets = new Map()
    // Maps the outgoing Request object to its gate lease. The response hook
    // receives the same Request instance the request hook saw, so the two halves
    // of a lease meet here.
    const leases = new WeakMap()
    // Maps the outgoing Request object to the session and budget group it
    // belongs to, whether or not it ever took a slot. A request that timed out
    // waiting, or whose watchdog already released the lease, still has a
    // response, and that response says whether the group served this session
    // after all - which is what ends a run of concurrency holds.
    const requestContexts = new WeakMap()

    /**
     * The budget a provider id draws from. Providers that name the same group
     * share one budget, because the provider counts them against one limit.
     * A provider without a group gets a budget of its own.
     */
    const budgetFor = (providerID) => {
      if (!providerID) return undefined
      const entry = options.providers[providerID]
      if (entry === undefined) return undefined
      const limit = Number(entry?.concurrency ?? entry ?? 0)
      if (!Number.isFinite(limit) || limit <= 0) return undefined
      const group = entry?.group ?? providerID
      if (!budgets.has(group)) {
        const shared = new SharedSlots(join(options.lockDir, group), limit, options.maxHoldMs)
        budgets.set(group, new Budget(limit, shared, options.maxHoldMs))
      }
      return budgets.get(group)
    }

    // Members of one group draw from one budget, so they must agree on its
    // size. A mismatch would silently apply whichever limit was seen first.
    const groupLimits = new Map()
    for (const [providerID, entry] of Object.entries(options.providers)) {
      const limit = Number(entry?.concurrency ?? entry ?? 0)
      const group = entry?.group ?? providerID
      const known = groupLimits.get(group)
      if (known !== undefined && known !== limit) {
        const line = `group "${group}" mixes concurrency ${known} and ${limit}; using ${known} for every member`
        console.error(`[opencode-gate-plugin] ${line}`)
        if (options.log) writeLog(options.logFile, `conflict ${line}`)
      } else if (known === undefined) {
        groupLimits.set(group, limit)
      }
    }

    // A per-provider response timeout above `maxHoldMs` is capped by `timingFor`,
    // so the request would be given a watchdog and an expiring lease that
    // disagree. Report the value that will not be honoured.
    for (const [providerID, entry] of Object.entries(options.providers)) {
      if (!entry || typeof entry !== "object") continue
      const requested = entry.responseTimeoutMs
      if (Number.isFinite(requested) && requested > options.maxHoldMs) {
        const line = `${providerID}: responseTimeoutMs ${requested} exceeds maxHoldMs ${options.maxHoldMs}; using ${options.maxHoldMs}`
        console.error(`[opencode-gate-plugin] ${line}`)
        if (options.log) writeLog(options.logFile, `conflict ${line}`)
      }
      const hold = entry.holdReleaseMs
      if (Number.isFinite(hold) && hold > options.maxHoldMs) {
        const holdLine = `${providerID}: holdReleaseMs ${hold} exceeds maxHoldMs ${options.maxHoldMs}; the lease ends the hold early`
        console.error(`[opencode-gate-plugin] ${holdLine}`)
        if (options.log) writeLog(options.logFile, `conflict ${holdLine}`)
      }
    }

    if (options.log) {
      const summary = Object.entries(options.providers)
        .map(([providerID, entry]) => {
          const limit = Number(entry?.concurrency ?? entry ?? 0)
          const group = entry?.group ?? providerID
          return `${providerID}->${group}(${limit})`
        })
        .join(", ")
      const line = `limits: ${summary || "(none)"} lockDir=${options.lockDir}`
      console.error(`[opencode-gate-plugin] ${line}`)
      writeLog(options.logFile, `setup ${line}`)
    }

    // Providers that answered with an exhausted allowance, and when that
    // allowance comes back. The allowance belongs to the account behind the
    // key, so the state has to be shared between the OpenCode instances using
    // that key: one instance learning that a subscription is exhausted is
    // worth nothing if the next instance walks straight into it.
    const exhaustedFile = join(options.lockDir, "exhausted.json")

    /**
     * A per-provider override of a global timing option. An entry left as a
     * bare number has no overrides, and a non-positive or non-finite value is
     * treated as absent, so an older providers file keeps working unchanged.
     *
     * A response timeout is capped at `maxHoldMs`, because the lease and the
     * slot reaper both expire at that point: a longer one would name a watchdog
     * that can never fire before the slot is gone.
     */
    const timingFor = (providerID, key) => {
      const entry = options.providers[providerID]
      const value = entry && typeof entry === "object" ? entry[key] : undefined
      const base = Number.isFinite(value) && value > 0 ? value : options[key]
      return key === "responseTimeoutMs" ? Math.min(base, options.maxHoldMs) : base
    }

    const whoOf = (event) =>
      `${event.sessionID ?? "(no session)"}${event.agent ? ` (${event.agent})` : ""}`

    // How many concurrency rejections in a row the gate has answered with a
    // retry, per session and budget group. The key names the group rather than
    // the provider because the members of a group share one budget and one
    // saturation, so a rejection seen through one member is the group's.
    const concurrencyHolds = new Map()

    const readExhausted = () => {
      try {
        const parsed = JSON.parse(readFileSync(exhaustedFile, "utf8"))
        return parsed && typeof parsed === "object" ? parsed : {}
      } catch {
        return {}
      }
    }

    const writeExhausted = (state) => {
      try {
        mkdirSync(options.lockDir, { recursive: true })
        writeFileSync(exhaustedFile, JSON.stringify(state))
      } catch {
        // The state is an optimisation; losing it costs one wasted request.
      }
    }

    /**
     * The budget group a provider draws from. Providers that share an API key
     * share one plan, so one allowance covers all of them.
     */
    const groupOf = (providerID) => {
      const entry = options.providers[providerID]
      return entry?.group ?? providerID
    }

    /**
     * The providers whose allowance is gone, right now.
     *
     * The exhaustion is recorded against the budget group rather than the
     * provider that answered, because an empty allowance on AIReiter's
     * OpenAI-compatible endpoint empties its Anthropic endpoint too: they are
     * two provider ids on one key and one plan.
     */
    const exhaustedProviders = () => {
      const now = Date.now()
      const state = readExhausted()
      const groups = new Set()
      let changed = false
      for (const [group, until] of Object.entries(state)) {
        if (!Number.isFinite(until) || until <= now) {
          delete state[group]
          changed = true
          continue
        }
        groups.add(group)
      }
      if (changed) writeExhausted(state)
      const ids = new Set()
      for (const providerID of Object.keys(options.providers)) {
        if (groups.has(groupOf(providerID))) ids.add(providerID)
      }
      return ids
    }

    /** Records that a budget group's allowance is gone, until it says otherwise. */
    const markExhausted = (providerID, until) => {
      const state = readExhausted()
      const group = groupOf(providerID)
      if (state[group] === until) return
      state[group] = until
      writeExhausted(state)
    }

    // The agent chains, read once at setup. The routing decision needs the
    // chain of the agent that owns the session, and that lives in
    // oh-my-opencode-slim's configuration.
    let chains
    if (options.routing.enabled) {
      const loaded = Routing.readChains(options.routing.configPath, options.routing.preset)
      chains = loaded?.chains
      if (chains && options.routing.localFallback) {
        for (const [agent, chain] of chains) {
          chains.set(agent, Routing.withLocalFallback(chain, options.routing.localFallback))
        }
      }
      if (!chains) {
        const line = `routing enabled but no agent chains were found in ${options.routing.configPath}`
        console.error(`[opencode-gate-plugin] ${line}`)
        writeLog(options.logFile, `setup ${line}`)
      }
    }

    /**
     * The model this plugin last set on a session, and the model the session
     * carried when the plugin moved it off the user's own choice.
     *
     * Routing only owns a session it moved itself. A model outside the agent's
     * chain is the user's choice, and snapping such a session back to the head
     * on every prompt is what makes a manual choice unusable: the session is
     * left alone until its own provider's allowance is gone, and it is given
     * back as soon as that provider can answer again.
     */
    const routedModels = new Map()
    const displacedModels = new Map()

    if (options.routing?.enabled && options.log) {
      const line = `routing enabled, ${chains?.size ?? 0} agent chains`
      console.error(`[opencode-gate-plugin] ${line}`)
      writeLog(options.logFile, `setup ${line}`)
    }

    /**
     * The providers that currently have no free slot. A budget that is
     * saturated is one whose every slot is taken, in this process and in the
     * others sharing the key.
     */
    const saturatedProviderIDs = () => {
      const ids = new Set()
      for (const [providerID, entry] of Object.entries(options.providers)) {
        const budget = budgetFor(providerID)
        if (!budget) continue
        if (budget.saturated) ids.add(providerID)
      }
      return ids
    }

    // Decide the model for an upcoming turn, before the session's model is
    // resolved for it. The chain is walked from the head every time, so a
    // provider that was skipped because it was busy is picked again as soon
    // as it is free.
    if (options.routing?.enabled && chains) {
      await ctx.session.hook("prompt", async (event) => {
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID })
          // A session that has not run yet carries no agent, and the runner
          // picks the default one for it. The agent list starts with that
          // default, so it is the same choice the runner would make.
          let agent = session?.agent
          if (!agent) {
            // The agent list starts with the default agent, which is the one
            // the runner would pick for a session that carries none.
            const listed = await ctx.agent.list()
            agent = listed?.data?.[0]?.name
          }
          const current = session?.model
            ? `${session.model.providerID}/${session.model.id}`
            : undefined
          const chain = agent ? chains.get(agent) : undefined
          if (!chain) {
            // A preset names the agents it knows. An agent outside it has no
            // chain, and the local model is still its last resort once its own
            // provider's allowance is gone.
            const target = Routing.selectLocalFallback({
              current: session?.model,
              fallback: options.routing.localFallback,
              exhausted: exhaustedProviders(),
            })
            if (!target) return
            await ctx.session.switchModel({ sessionID: event.sessionID, model: target })
            if (options.log) {
              const who = agent ? ` (${agent})` : ""
              const line = `${event.sessionID}${who}: routing ${current ?? "(none)"} -> ${target.providerID}/${target.id}, no chain names this agent`
              console.error(`[opencode-gate-plugin] ${line}`)
              writeLog(options.logFile, `route ${line}`)
            }
            return
          }
          const saturated = saturatedProviderIDs()
          const exhausted = exhaustedProviders()
          // A session the plugin has not set is on the user's own model, and
          // only an exhausted allowance justifies moving off it.
          const owned = current !== undefined && routedModels.get(event.sessionID) === current
          let target
          let restored = false
          if (owned) {
            const displaced = displacedModels.get(event.sessionID)
            if (displaced) {
              const providerID = displaced.split("/")[0]
              if (!exhausted.has(providerID) && !saturated.has(providerID)) {
                // The user's own model answers again, so the session goes back
                // to it before the chain is considered at all.
                const parsed = Routing.parseModelReference(displaced)
                if (parsed) {
                  target = { providerID: parsed.providerID, id: parsed.modelID, variant: parsed.variant }
                  restored = true
                  routedModels.delete(event.sessionID)
                  displacedModels.delete(event.sessionID)
                }
              }
            }
            if (!target) {
              // A session the plugin owns falls back to the head as soon as it
              // is free, then walks down the chain while it is not.
              const head = Routing.selectHeadModel({ chain, current, saturated, exhausted })
              const away = Routing.selectModel({ chain, current, saturated, exhausted })
              target = head ?? away
            }
          } else if (current !== undefined) {
            target = Routing.selectModelWhenExhausted({ chain, current, saturated, exhausted })
            if (target) displacedModels.set(event.sessionID, current)
          } else {
            // A session that has not run yet carries no model of its own, so it
            // starts on the chain like the runner would start it.
            const head = Routing.selectHeadModel({ chain, current, saturated, exhausted })
            const away = Routing.selectModel({ chain, current, saturated, exhausted })
            target = head ?? away
          }
          if (!target) return
          await ctx.session.switchModel({ sessionID: event.sessionID, model: target })
          if (!restored) routedModels.set(event.sessionID, `${target.providerID}/${target.id}`)
          if (options.log) {
            const from = current ?? "(none)"
            const why = restored ? ", back to the model it displaced" : ""
            const line = `${event.sessionID}: routing ${from} -> ${target.providerID}/${target.id}${why}`
            console.error(`[opencode-gate-plugin] ${line}`)
            writeLog(options.logFile, `route ${line}`)
          }
        } catch (error) {
          if (options.log) {
            writeLog(options.logFile, `route failed: ${error?.message ?? error} :: ${error?.stack?.split("\n")[1] ?? ""}`)
          }
        }
      })
    }

    // Acquire before the request leaves the process.
    await ctx.session.hook("http.request", async (event) => {
      const budget = budgetFor(event.model?.providerID)
      if (!budget) return
      const providerID = event.model.providerID
      // The hook carries the session and the agent, which is what makes a wait
      // attributable: without them the log says a request waited but not whose.
      const owner = { sessionID: event.sessionID, agent: event.agent, providerID, kind: event.kind ?? "unknown" }
      const group = groupOf(providerID)
      const acquireTimeoutMs = timingFor(providerID, "acquireTimeoutMs")
      const responseTimeoutMs = timingFor(providerID, "responseTimeoutMs")
      const who = whoOf(event)
      const kind = event.kind ?? "unknown"
      const started = Date.now()
      requestContexts.set(event.request, { sessionID: event.sessionID, providerID, group })
      if (budget.saturated && options.log) {
        const line = `${providerID}: waiting for a free slot (local=${budget.local}/${budget.limit}) for ${who} kind=${kind}`
        console.error(`[opencode-gate-plugin] ${line}`)
        writeLog(options.logFile, `wait ${line}`)
      }
      let release
      try {
        release = await budget.acquire(acquireTimeoutMs, options.pollIntervalMs, owner)
      } catch (error) {
        // The lock directory is unusable. Without it the budget cannot be
        // shared, so the request goes out ungated and the reason is recorded.
        const line = `${providerID}: gate unavailable (${error?.code ?? error}), sending ungated for ${who}`
        console.error(`[opencode-gate-plugin] ${line}`)
        if (options.log) writeLog(options.logFile, `unavailable ${line}`)
        return
      }
      if (!release) {
        const line = `${providerID}: timed out waiting for a slot after ${acquireTimeoutMs}ms, sending ungated for ${who}`
        console.error(`[opencode-gate-plugin] ${line}`)
        if (options.log) writeLog(options.logFile, `timeout ${line}`)
        return
      }
      const waited = Date.now() - started
      if (options.log) {
        writeLog(options.logFile, `acquired ${providerID} waited=${waited}ms for ${who} kind=${kind}`)
      }
      // A response that never arrives leaves the lease held. The watchdog
      // releases it, and the response hook cancels the watchdog once the
      // response is in.
      const watchdog = setTimeout(() => {
        if (!leases.has(event.request)) return
        leases.delete(event.request)
        release()
        if (options.log) {
          writeLog(options.logFile, `watchdog ${providerID} released a request with no response for ${who}`)
        }
      }, responseTimeoutMs)
      if (typeof watchdog.unref === "function") watchdog.unref()
      leases.set(event.request, { release, providerID, group, watchdog, owner })
    })

    // The response hook is the first point where the body exists, so the slot
    // is held until the body is fully consumed or the stream is torn down.
    await ctx.session.hook("http.response", async (event) => {
      const lease = leases.get(event.request)
      // The context outlives the lease. A request that timed out waiting for a
      // slot never had one, and a watchdog releases one before a late response
      // arrives; either way the response still names the provider and the group
      // it was aimed at, which is what the hold reset and the allowance check
      // need.
      const context = requestContexts.get(event.request)
      if (context) requestContexts.delete(event.request)

      const response = event.response
      const providerID = lease?.providerID ?? context?.providerID

      // A response that arrived at all means the group served this session, so
      // the run of concurrency holds from earlier is over.
      if (response.status < 400) {
        const sessionID = lease?.owner?.sessionID ?? context?.sessionID ?? event.sessionID
        const group = lease?.group ?? context?.group
        if (sessionID && group) concurrencyHolds.delete(`${sessionID}:${group}`)
      }

      // The allowance can be reported with several status codes. Command Code
      // answers a 400 for an empty balance, AIReiter and OpenCode Go answer a
      // 429, and a 402 is the plain payment-required answer.
      //
      // The check runs even when the lease is gone: a response can arrive after
      // the watchdog released the slot, and a dead allowance is worth recording
      // whether or not the request was still holding one. The body is buffered
      // rather than cloned for the reason `bufferBody` states.
      const reported = response.status === 400 || response.status === 402 || response.status === 429
      if (reported && providerID && response.body) {
        const buffered = await bufferBody(response.body)
        if (buffered.text && Routing.isExhaustedResponse(response.status, buffered.text)) {
          const resetSeconds = Routing.parseResetSeconds(buffered.text)
          const entry = options.providers[providerID]
          const dailyOffset =
            entry && typeof entry === "object" ? entry.dailyResetUtcOffsetMinutes : undefined
          const daily = Number.isFinite(dailyOffset)
            && Routing.isDailyQuotaExhausted(response.status, buffered.text)
          const dailyMs = daily ? Routing.msUntilDailyReset(Date.now(), dailyOffset) : undefined
          const until = Date.now()
            + (resetSeconds ? resetSeconds * 1000 : dailyMs ?? options.routing.exhaustedTtlMs)
          const state = readExhausted()
          const group = groupOf(providerID)
          const current = state[group]
          // A later deadline wins: a short TTL already recorded must not keep
          // a daily-quota 402 from holding the provider until the real reset.
          if (!Number.isFinite(current) || current < until) {
            markExhausted(providerID, until)
            if (options.log) {
              const when = resetSeconds
                ? `resets in ${Math.round(resetSeconds / 3600)}h`
                : daily
                  ? `the daily reset in ${Math.round((dailyMs ?? 0) / 60000)}min`
                  : `for ${Math.round(options.routing.exhaustedTtlMs / 60000)}min`
              const line = `${providerID}: allowance exhausted, skipping it until it ${when}`
              console.error(`[opencode-gate-plugin] ${line}`)
              writeLog(options.logFile, `exhausted ${line}`)
            }
          }
        }
        event.response = new Response(buffered.reader, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }

      // Whatever follows only concerns the slot the lease is holding.
      if (!lease) return
      leases.delete(event.request)
      if (lease.watchdog) clearTimeout(lease.watchdog)

      // With `holdReleaseForRetryAfter` or a `holdReleaseMs` the slot outlives
      // the response: the first because the provider's `Retry-After` says the
      // finished request still counts as in flight, the second because a
      // provider may keep counting it for a fixed grace period the response
      // never reports. When both name a hold, the longer one wins. The lease's
      // own `maxHoldMs` timer is not cancelled, so it still force-releases a
      // slot that is being held, and `release` ignores the second call.
      const fixedHoldMs = timingFor(lease.providerID, "holdReleaseMs")
      let holdMs = fixedHoldMs > 0 ? fixedHoldMs : undefined
      if (holdMs !== undefined && options.log) {
        const line = `${lease.providerID}: holding the slot ${holdMs}ms after the response (holdReleaseMs)`
        console.error(`[opencode-gate-plugin] ${line}`)
        writeLog(options.logFile, `hold-release ${line}`)
      }
      if (options.holdReleaseForRetryAfter) {
        const requested = parseRetryAfterMs(response.headers.get("retry-after"))
        if (requested !== undefined) {
          const retryHoldMs = Math.min(requested, MAX_RETRY_AFTER_HOLD_MS)
          if (holdMs === undefined || retryHoldMs > holdMs) holdMs = retryHoldMs
          if (options.log) {
            const capped = requested > MAX_RETRY_AFTER_HOLD_MS ? ` (capped from ${requested}ms)` : ""
            const line = `${lease.providerID}: holding the slot ${retryHoldMs}ms for Retry-After${capped}`
            console.error(`[opencode-gate-plugin] ${line}`)
            writeLog(options.logFile, `retry-after ${line}`)
          }
        }
      }
      let finished = false
      const finish = () => {
        if (holdMs === undefined) return lease.release()
        if (finished) return
        finished = true
        const hold = setTimeout(lease.release, holdMs)
        if (typeof hold.unref === "function") hold.unref()
      }

      const body = event.response.body
      if (!body) {
        finish()
        return
      }
      if (options.log && response.status !== 200) {
        const who = `${lease.owner?.sessionID ?? event.sessionID}${
          lease.owner?.agent ? ` (${lease.owner.agent})` : ""
        }`
        writeLog(options.logFile, `response ${lease.providerID} status=${response.status} for ${who}`)
      }
      // A provider whose allowance is exhausted cannot answer at all until its
      // quota resets, so the router skips it in the meantime. A provider that is
      // merely saturated is not exhausted: it comes back into rotation as soon
      // as it has a free slot.
      const reader = body.getReader()
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              finish()
              controller.close()
              return
            }
            controller.enqueue(value)
          } catch (error) {
            finish()
            controller.error(error)
          }
        },
        async cancel(reason) {
          finish()
          await reader.cancel(reason)
        },
      })

      event.response = new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    })

    // Keep a request that the provider rejected for concurrency on the same
    // model. A saturated provider recovers by waiting, so advancing the
    // fallback chain spends the chain on nothing.
    if (options.holdModelOnConcurrencyError) {
      await ctx.session.hook("retry", async (event) => {
        const providerID = event.model?.providerID
        if (!budgetFor(providerID)) return
        // A wallet with no allowance cannot answer any request, and holding it
        // spends one more request per cycle. With oh-my-opencode-slim loaded a
        // `retry: false` makes it switch the session's model in place, which is
        // the move that gets the turn answered.
        if (exhaustedProviders().has(providerID)) {
          if (options.log) {
            const until = readExhausted()[groupOf(providerID)]
            const reset = Number.isFinite(until) ? new Date(until).toISOString() : "an unknown time"
            const line = `${providerID}: not retrying for ${whoOf(event)}, the group's allowance is gone until ${reset}`
            console.error(`[opencode-gate-plugin] ${line}`)
            writeLog(options.logFile, `exhausted ${line}`)
          }
          event.decision = { retry: false }
          return
        }
        if (!isConcurrencyRejection(event.error)) return
        // oh-my-opencode-slim absorbs the host's retries and only advances the
        // agent's chain once this hook stops answering for the same model, so an
        // unconditional hold converts a long saturation into no progress at all:
        // every cycle waits, times out, is rejected, and is held again. Past the
        // cap the decision is left to the host, which lets the chain move.
        const group = groupOf(providerID)
        const holdKey = `${event.sessionID}:${group}`
        const held = concurrencyHolds.get(holdKey) ?? { count: 0 }
        held.count++
        concurrencyHolds.set(holdKey, held)
        if (held.count > options.maxConcurrencyHolds) {
          if (options.log) {
            const line = `${providerID}: abandoning the hold after ${held.count} concurrency rejections for group "${group}" for ${whoOf(event)}, leaving the chain to advance`
            console.error(`[opencode-gate-plugin] ${line}`)
            writeLog(options.logFile, `release ${line}`)
          }
          return
        }
        // Never shorten a delay the host already computed from the provider's
        // `Retry-After`; that delay is what keeps a saturated provider from
        // being hammered.
        const delay = Math.max(options.concurrencyRetryDelayMs, event.decision?.delay ?? 0)
        if (options.log) {
          const line = `${providerID}: concurrency rejection ${held.count}/${options.maxConcurrencyHolds}, retrying the same model in ${delay}ms for ${whoOf(event)}`
          console.error(`[opencode-gate-plugin] ${line}`)
          writeLog(options.logFile, `hold ${line}`)
        }
        event.decision = { retry: true, delay }
      })
    }

    return () => {
      budgets.clear()
      concurrencyHolds.clear()
    }
  },
}
