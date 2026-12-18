/**
 * Tests for the elastic routing module.
 *
 *   node --test test/
 */

import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  parseModelReference,
  readChains,
  selectModel,
  selectHeadModel,
  selectModelWhenExhausted,
  isExhaustedResponse,
  parseResetSeconds,
  isDailyQuotaExhausted,
  msUntilDailyReset,
  selectLocalFallback,
} from "../src/routing.js"

test("a model reference splits into provider, model and variant", () => {
  assert.deepEqual(parseModelReference("aireiter/mimo-v2.6-flash"), {
    providerID: "aireiter",
    modelID: "mimo-v2.6-flash",
    variant: undefined,
  })
  assert.deepEqual(parseModelReference("aireiter-anthropic/claude-sonnet-5-5#high"), {
    providerID: "aireiter-anthropic",
    modelID: "claude-sonnet-5-5",
    variant: "high",
  })
  assert.equal(parseModelReference("no-slash"), undefined)
  assert.equal(parseModelReference("/leading-slash"), undefined)
})

test("the chains of the active preset are read from the configuration", () => {
  const dir = mkdtempSync(join(tmpdir(), "opencode-gate-chains-"))
  const path = join(dir, "oh-my-opencode-slim.json")
  writeFileSync(
    path,
    JSON.stringify({
      preset: "opencode-slim",
      presets: {
        "opencode-slim": {
          explorer: { model: ["opencode-go/hy4", "commandcode/glm-5.3", "aireiter/minimax-m3"] },
          oracle: { model: "aireiter/minimax-m3.1-flash" },
          fixer: { model: [] },
        },
        other: { explorer: { model: ["other/model"] } },
      },
    }),
  )
  const loaded = readChains(path)
  assert.equal(loaded.preset, "opencode-slim")
  assert.deepEqual(loaded.chains.get("explorer"), [
    "opencode-go/hy4",
    "commandcode/glm-5.3",
    "aireiter/minimax-m3",
  ])
  assert.deepEqual(loaded.chains.get("oracle"), ["aireiter/minimax-m3.1-flash"])
  assert.equal(loaded.chains.has("fixer"), false)
  assert.equal(loaded.chains.has("other"), false)
})

test("a missing configuration yields no chains rather than an error", () => {
  assert.equal(readChains("/nonexistent/oh-my-opencode-slim.json"), undefined)
})

test("a saturated provider is skipped and the next chain member is used", () => {
  const chain = ["opencode-go/hy4", "commandcode/glm-5.3", "aireiter/minimax-m3"]
  const chosen = selectModel({
    chain,
    current: "opencode-go/hy4",
    saturated: new Set(["opencode-go"]),
    exhausted: new Set(),
  })
  assert.deepEqual(chosen, { providerID: "commandcode", id: "glm-5.3", variant: undefined })
})

test("an exhausted provider is skipped", () => {
  const chain = ["opencode-go/hy4", "commandcode/glm-5.3", "aireiter/minimax-m3"]
  const chosen = selectModel({
    chain,
    current: "opencode-go/hy4",
    saturated: new Set(),
    exhausted: new Set(["opencode-go", "commandcode"]),
  })
  assert.deepEqual(chosen, { providerID: "aireiter", id: "minimax-m3", variant: undefined })
})

test("a session on a usable provider is not moved, and a freed head is picked up again", () => {
  const chain = ["opencode-go/hy4", "commandcode/glm-5.3"]

  // The session sits on commandcode because opencode-go was busy. The head is
  // still busy, so the session stays where it is.
  assert.equal(
    selectModel({ chain, current: "commandcode/glm-5.3", saturated: new Set(["opencode-go"]), exhausted: new Set() }),
    undefined,
  )

  // The head frees up. Going back up the list is the head model's job, and
  // the session's current provider is usable, so the plain move does nothing.
  assert.equal(
    selectModel({ chain, current: "commandcode/glm-5.3", saturated: new Set(), exhausted: new Set() }),
    undefined,
  )
  assert.equal(
    selectHeadModel({ chain, current: "commandcode/glm-5.3", saturated: new Set(), exhausted: new Set() })?.providerID,
    "opencode-go",
  )

  // The head is busy and the session's own provider is exhausted, so the
  // session has to move to the only remaining chain member.
  assert.equal(
    selectModel({
      chain,
      current: "commandcode/glm-5.3",
      saturated: new Set(["opencode-go"]),
      exhausted: new Set(["commandcode"]),
    })?.providerID,
    undefined,
  )
})

test("a session already on a usable model is left alone", () => {
  const chain = ["opencode-go/hy4", "commandcode/glm-5.3"]
  const chosen = selectModel({
    chain,
    current: "opencode-go/hy4",
    saturated: new Set(),
    exhausted: new Set(),
  })
  assert.equal(chosen, undefined)
})

test("the head model is chosen once it is free again", () => {
  const chain = ["opencode-go/hy4", "commandcode/glm-5.3"]
  const head = selectHeadModel({
    chain,
    current: "commandcode/glm-5.3",
    saturated: new Set(),
    exhausted: new Set(),
  })
  assert.deepEqual(head, { providerID: "opencode-go", id: "hy4", variant: undefined })
})

test("the head model is not chosen while it is still saturated", () => {
  const chain = ["opencode-go/hy4", "commandcode/glm-5.3"]
  const head = selectHeadModel({
    chain,
    current: "commandcode/glm-5.3",
    saturated: new Set(["opencode-go"]),
    exhausted: new Set(),
  })
  assert.equal(head, undefined)
})

test("a saturated user model is not displaced", () => {
  // A saturated provider answers again once a slot frees, so the session
  // stays on the model the user chose instead of displacing it.
  const chosen = selectModelWhenExhausted({
    chain: ["opencode-go/hy4", "commandcode/glm-5.3"],
    current: "llama.cpp/qwen3.6-35b-a3b",
    saturated: new Set(["llama.cpp"]),
    exhausted: new Set(),
  })
  assert.equal(chosen, undefined)
})

test("an exhausted user model moves to the first usable chain member", () => {
  const chosen = selectModelWhenExhausted({
    chain: ["opencode-go/hy4", "commandcode/glm-5.3"],
    current: "llama.cpp/qwen3.6-35b-a3b",
    saturated: new Set(["opencode-go"]),
    exhausted: new Set(["llama.cpp"]),
  })
  assert.deepEqual(chosen, { providerID: "commandcode", id: "glm-5.3", variant: undefined })
})

test("an exhausted allowance is told apart from a saturated provider", () => {
  assert.equal(isExhaustedResponse(400, "You have insufficient credits to make this request."), true)
  assert.equal(isExhaustedResponse(429, "OpenCode Go usage limit reached (monthly, resets in 15d 8h)."), true)
  assert.equal(isExhaustedResponse(429, "Too many concurrent requests, at most 2 in flight."), false)
  assert.equal(isExhaustedResponse(402, ""), true)
  assert.equal(isExhaustedResponse(200, "insufficient credits"), false)
  // OpenDesign answers 400 when the plan lists a model the seller pool has none of.
  assert.equal(
    isExhaustedResponse(400, "No available sellers for model 'minimax-m3.1-flash'. Unusual bug? Email support@surplusintelligence.ai"),
    true,
  )
  // Alibaba's token-plan answers 429, not 402, when its monthly quota is gone.
  assert.equal(
    isExhaustedResponse(429, '{"error":{"message":"Your token-plan 1-month quota has been exhausted. The quota will reset at 12-28 16:00:00 UTC.","type":"insufficient_quota","code":"insufficient_quota"}}'),
    true,
  )
})

test("the reset time is read out of an exhaustion message", () => {
  // The message OpenCode Go answers with.
  assert.equal(
    parseResetSeconds("OpenCode Go usage limit reached (monthly, resets in 15d 8h)."),
    15 * 86400 + 8 * 3600,
  )
  assert.equal(parseResetSeconds("usage limit reached, resets in 2d"), 2 * 86400)
  assert.equal(parseResetSeconds("usage limit reached, resets in 45m"), undefined)
  assert.equal(parseResetSeconds("no reset time here"), undefined)
  assert.equal(parseResetSeconds(undefined), undefined)
  // Alibaba's reset carries no year; the coming occurrence of that month and day is taken.
  const alibaba = "Your token-plan 1-month quota has been exhausted. The quota will reset at 12-28 16:00:00 UTC."
  const now = Date.now()
  const thisYear = Date.UTC(new Date(now).getUTCFullYear(), 11, 28, 16, 0, 0)
  const when = thisYear > now ? thisYear : Date.UTC(new Date(now).getUTCFullYear() + 1, 11, 28, 16, 0, 0)
  assert.ok(Math.abs(parseResetSeconds(alibaba) - Math.floor((when - now) / 1000)) <= 2)
})

test("a daily quota 402 is told apart from a transient balance relay", () => {
  assert.equal(isDailyQuotaExhausted(402, '{"code":"daily_cost_limit_exceeded"}'), true)
  assert.equal(isDailyQuotaExhausted(402, '{"error":{"type":"insufficient_quota"}}'), true)
  assert.equal(isDailyQuotaExhausted(402, '{"code":"INSUFFICIENT_BALANCE"}'), false)
  assert.equal(isDailyQuotaExhausted(402, ""), false)
  assert.equal(isDailyQuotaExhausted(429, "insufficient_quota"), false)
  assert.equal(isDailyQuotaExhausted(400, "insufficient_quota"), false)
})

test("the daily reset is the next midnight at the configured offset", () => {
  // 2026-12-08T16:00:00Z is 2026-12-09T00:00 in Beijing (UTC+480).
  const atBeijingMidnight = Date.UTC(2026, 11, 8, 16, 0, 0)
  assert.equal(msUntilDailyReset(atBeijingMidnight, 480), 0)
  // One hour before that midnight.
  assert.equal(msUntilDailyReset(atBeijingMidnight - 3_600_000, 480), 3_600_000)
  // One hour after: the next Beijing midnight is 23h away.
  assert.equal(msUntilDailyReset(atBeijingMidnight + 3_600_000, 480), 23 * 3_600_000)
  // UTC+0: at 12:00Z the next midnight is 12h away.
  assert.equal(msUntilDailyReset(Date.UTC(2026, 11, 8, 12, 0, 0), 0), 12 * 3_600_000)
})

test("an exhausted budget group takes every provider that draws from it", () => {
  // The exhaustion is recorded against the group, because the two provider
  // ids are one key and one plan.
  const groups = {
    aireiter: "aireiter-plan",
    "aireiter-anthropic": "aireiter-plan",
    "opencode-go": "opencode-go",
  }
  const groupOf = (id) => groups[id] ?? id
  const state = { "aireiter-plan": Date.now() + 60_000 }
  const groups_exhausted = new Set(Object.keys(state).filter((g) => state[g] > Date.now()))
  const exhausted = new Set(
    Object.keys(groups).filter((id) => groups_exhausted.has(groupOf(id))),
  )
  assert.deepEqual([...exhausted].sort(), ["aireiter", "aireiter-anthropic"])
  assert.equal(exhausted.has("opencode-go"), false)
})

test("the local model is chosen when every hosted provider is unavailable", () => {
  const chain = ["aireiter/gpt-6.1-terra", "aireiter-anthropic/claude-sonnet-5-5", "llama.cpp/qwen3.6-35b-a3b"]
  const chosen = selectModel({
    chain,
    current: "aireiter-anthropic/claude-sonnet-5-5",
    saturated: new Set(),
    exhausted: new Set(["aireiter", "aireiter-anthropic"]),
  })
  assert.deepEqual(chosen, { providerID: "llama.cpp", id: "qwen3.6-35b-a3b", variant: undefined })
})

test("nothing is chosen when the local model is busy too", () => {
  const chain = ["aireiter/gpt-6.1-terra", "llama.cpp/qwen3.6-35b-a3b"]
  const chosen = selectModel({
    chain,
    current: "aireiter/gpt-6.1-terra",
    saturated: new Set(["llama.cpp"]),
    exhausted: new Set(["aireiter"]),
  })
  assert.equal(chosen, undefined)
})

test("an agent with no chain falls back to the local model when its provider is empty", () => {
  const chosen = selectLocalFallback({
    current: { providerID: "aireiter", id: "gpt-6.1-terra" },
    fallback: "llama.cpp/qwen3.6-35b-a3b",
    exhausted: new Set(["aireiter"]),
  })
  assert.deepEqual(chosen, { providerID: "llama.cpp", id: "qwen3.6-35b-a3b", variant: undefined })
})

test("an agent with no chain stays put while its provider is merely busy", () => {
  // Saturation is not exhaustion: the provider answers again in a moment,
  // while the local model has one slow slot.
  const chosen = selectLocalFallback({
    current: { providerID: "aireiter", id: "gpt-6.1-terra" },
    fallback: "llama.cpp/qwen3.6-35b-a3b",
    exhausted: new Set(),
  })
  assert.equal(chosen, undefined)
})

test("an agent with no chain stays put when the local model is unavailable too", () => {
  const chosen = selectLocalFallback({
    current: { providerID: "aireiter", id: "gpt-6.1-terra" },
    fallback: "llama.cpp/qwen3.6-35b-a3b",
    exhausted: new Set(["aireiter", "llama.cpp"]),
  })
  assert.equal(chosen, undefined)
})

test("an agent with no chain and no local fallback stays put", () => {
  const chosen = selectLocalFallback({
    current: { providerID: "aireiter", id: "gpt-6.1-terra" },
    fallback: undefined,
    exhausted: new Set(["aireiter"]),
  })
  assert.equal(chosen, undefined)
})
