# Plan: saturation-aware routing

This document records what the gate does today, what it does not do, and the
work needed to close the gap. It was written after measuring the three
subscriptions this plugin is used with, and after reading the OpenCode v2.0.30
plugin API and the oh-my-opencode-slim runtime.

## What the gate does today

The gate holds a slot per provider, shared across processes, and releases it
when the response body ends. A request that finds the provider saturated waits
in the `http.request` hook instead of being rejected.

### Do subagent requests count?

**Yes.** Verified on 2026-11-22 by spawning three parallel Explorer subagents
and reading the gate log:

```
acquired aireiter-anthropic waited=1ms
acquired opencode-go waited=1ms
response opencode-go status=429
response opencode-go status=429
response opencode-go status=429
acquired commandcode waited=1ms
response commandcode status=400
```

The session table confirms the subagent sessions were children (`parent_id`
set). The reason is structural: the plugin registers `session.hook(...)` on the
**location**'s hook service, not on a session. Every session in that location,
parent and child alike, goes through the same hook and therefore the same
budget.

This is the correct behaviour. The provider's limit is per API key, and a
subagent is an independent stream of requests against it. An orchestrator that
fans out five subagents onto one provider spends five slots, not one.

### Does it handle the oh-my-opencode-slim fallback?

Partly, and the interaction is worth stating precisely.

When a provider answers 429, oh-my-opencode-slim classifies it as a provider
failure and **advances the chain**:

- `PROVIDER_STATUS_CODES` contains `429`, so `failoverScope` returns
  `"provider"`.
- In the retry hook, `handleV2Retry` calls `absorbHostRetry`, which returns
  true while `sessionRetries < maxRetries`. The user's `fallback.maxRetries` is
  5, so up to five host retries are absorbed **per session** before the chain
  advances.
- `absorbHostRetry` also refuses to absorb when the host's retry delay exceeds
  `MAX_HOST_RETRY_DELAY_MS` (30 minutes).

So a 429 does not immediately burn the chain, but it does consume the session's
retry budget, and the chain does advance once that budget is spent.

The gate changes this in two ways:

1. It **prevents** most 429s. Measured on 2026-11-22, three parallel requests
   against the live server produced waits of 4.7 s, 9 s, 11 s and 22 s and
   **zero** 429s. A provider that is never rejected does not consume the
   session's retry budget, so the chain survives.
2. When a 429 does get through, the gate's own `retry` hook forces
   `{retry: true, delay}` and takes the maximum of the host's delay and its
   own, so the provider's `Retry-After` is never shortened.

### Does it route to the next model in the chain?

**Yes, with `routing` enabled.** A request whose provider is saturated goes to
the next model in the agent's chain instead of waiting for a slot, and the next
request goes back to the head of the chain once the provider frees up.

The chain is walked from the head on every prompt, so the routing is elastic
rather than a one-way descent. A provider that was skipped because it was busy
is picked again as soon as it is free.

Measured live on 2026-11-22:

```
route ses_rf_e: routing aireiter/mimo-v2.6-flash -> opencode-go/mimo-v2.6-flash
response opencode-go status=429
exhausted opencode-go: allowance exhausted, skipping it until it resets in 367h
response commandcode status=400
exhausted commandcode: allowance exhausted, skipping it until it for 30min
```

Implemented in [#1](https://github.com/BaconDroid/opencode-gate-plugin/issues/1).

## Why the routing feature cannot live in the HTTP hook

`ctx.session.switchModel({sessionID, model})` exists in the public plugin API.
Reading the OpenCode v2.0.30 source:

- `Session.switchModel` publishes `SessionEvent.ModelSelected`.
- `session/projector.ts` writes that event to the session record.
- The model is resolved per turn from the session record.

So `switchModel` changes the model for the session's **next** request. It does
not rewrite the request in flight. By the time `http.request` fires, the model
has already been resolved and the request body has been built against it.

The interception point has to be **before the model is resolved for a turn**:
the `session.hook("prompt")` hook, or the `context` hook, which run during
request preparation.

## The other half: providers that are broken, not busy

The three subscriptions on this host, measured on 2026-11-22:

| Provider | Answer | Class |
| --- | --- | --- |
| `opencode-go` | `429 GoUsageLimitError`, monthly limit reached, resets in 15d 8h | exhausted |
| `commandcode` | `400 insufficient credits` | exhausted |
| `aireiter` | works, 2 concurrent per key | saturated, not exhausted |

Only `aireiter` is usable at the moment. A subagent whose chain is
`["opencode-go/hy4", "commandcode/z-ai/glm-5.3-flash", "aireiter-anthropic/minimax-m3.1-flash"]`
therefore burns its first two entries on providers that cannot answer.

The gate makes this worse than it needs to be: it grants a slot to a request
aimed at an exhausted provider, the request fails, and the slot is spent on
nothing. Six parallel subagents produced six such failures, and the message
each time was `insufficient credits`.

Tracked in [#5](https://github.com/BaconDroid/opencode-gate-plugin/issues/5).

**This is implemented.** A provider whose allowance is exhausted is left out
of the rotation until its quota resets, and the reset time is read from the
provider's own message. The exhausted state is shared through a file under
`lockDir`, so another OpenCode instance on the same key does not walk into an
empty subscription.

See [#5](https://github.com/BaconDroid/opencode-gate-plugin/issues/5).

## Discounted hours: one entry per model, one rate

Some plans price the same model differently depending on the hour. The Alibaba
Token Plan discounts six models by 50-60% between 22:00 and 08:00 UTC+8, which is
09:00-19:00 US Eastern under standard time and 10:00-20:00 under daylight time -
China keeps one offset all year, so the local translation moves with the
deployment's own clock. The pricing table carries the discounted rate for those
six, deliberately: the window is the working day, not an occasional hour a model
might hit.

That coincidence is the whole answer: a model needs **one** chain entry and
**one** rate. The alternative, letting a model appear twice so that its
full-price rank can still beat the next model once its window closes, does not
survive contact with oh-my-opencode-slim. `selectFallbackModel` marks the failing
model in `sessionTried` and then takes
`chain.find((model) => !tried.has(model) && ...)`, where that set holds the
`provider/model` strings built by `resolveChain` from `entry.id` alone. A second
entry with the same id is skipped as already tried, and is reachable only through
the sticky-fallback branch that runs once the whole chain has been walked. Two
entries would need two ids, which means a second provider alias on the same
endpoint and the same key - sharing the gate's budget group, carrying its own
pricing row, and resolved by the catalog for scoring. A lot of machinery for a
second rank.

One rate is right whenever the discount window fully contains or fully excludes
the hours the deployment works. It is wrong only when the working day straddles
the boundary, and that question is about the schedule, not about the ranking:
with a 09:00 start the summer working day begins an hour before the window opens,
so for that hour the peak row is the correct one even though the rest of the day
is discounted.

### What keeps that decision honest

Two questions, in this order, and `scripts/select-models.py` can answer both
without a new mechanism.

First, does the working schedule cross the window boundary? That is a comparison
of the schedule with the window in both offsets, and it decides on its own
whether one rate can be right. If the work sits entirely inside or entirely
outside the window, the answer is one row, at that window's rate, whatever the
rankings say - two orders that differ only in positions the schedule never
reaches buy nothing.

Second, only when the schedule does cross the boundary: does the order actually
change across it? Score the candidates once with the discounted row and once with
the peak row and compare. A different order there means a fixed chain is wrong
for part of the day, and that is the point where a second model entry, or routing
that knows the hour, earns its cost. The check belongs next to the existing preset
validators, so the assumption is verified rather than restated.

The gate stays out of it either way. It holds no price data, and the hook surface
cannot change a model mid-turn: the model is part of the request body before
`http.request` fires.

### A fallback per provider

Independent of hours, the routing fallback is global today
(`routing.localFallback`), and it reaches a session by two different routes. For
an agent that has a chain, `Routing.withLocalFallback` appends it to every chain
once at setup, so it is an ordinary last chain entry. For an agent whose preset
names no chain, there is no list to append to and the `prompt` hook calls
`Routing.selectLocalFallback` directly.

A `fallbacks` map keyed by provider - `{ "aireiter": "llama.cpp/qwen3.6-35b-a3b" }`
- has to be consulted on both routes, and on the first one it cannot simply sit
before `selectLocalFallback`, which chain agents never reach:

- **Chain path**: when the walk over a chain's entries finds no candidate that is
  allowed - every one saturated, exhausted or out of its window - the provider
  being left gets one more try, its own fallback, and the appended shared entry is
  used only if that fails too.
- **No-chain path**: at the `selectLocalFallback` call site, the provider's
  fallback is tried before the shared one.

Precedence is the same on both: an allowed chain candidate, then the provider's
fallback, then `routing.localFallback`. A fallback target is checked like any
other candidate, so the walk cannot land on a model that is itself unavailable, and
the check is against the provider it would be leaving rather than against the
provider of the model that just failed.

That is a small change in `src/routing.js` plus one call in the `prompt` hook. It
needs no configuration format of its own beyond the map.

## Work

Ordered by value. Each item is an issue with acceptance criteria.

1. ~~**[#1] Route to the next model in the chain when the current provider is
   saturated.**~~ **Done.** The decision is made in the `prompt` hook, which
   is the last point where the session's model can still be changed.
2. ~~**[#5] Detect an exhausted provider and skip it.**~~ **Done.** The reset
   time is read from the provider's message and the state is shared on disk.
3. ~~**[#2] Document that subagents share the budget.**~~ **Done.**
4. **[#3] Name the slot holder.** The log says a request waited, not who held
   the slot. The session id is in the hook event already.
5. **[#4] A status command.** One command that answers "is the gate healthy,
   and who holds the slots", instead of reading log files by hand. It should
   also report the exhausted providers, since that state is now on disk.
6. **[#6] Honour `Retry-After` on release.** Currently unobservable: the live
   runs produced zero 429s, so the immediate release is already correct in
   practice. It is worth confirming rather than assuming.
7. **One rate per discounted model, and a per-provider fallback.** Decided in
   [Discounted hours](#discounted-hours-one-entry-per-model-one-rate) above: a
   model keeps one chain entry, and a second entry for its peak period would not
   be walked by oh-my-opencode-slim. Two follow-ups, neither an issue yet: the
   ranking check for models whose window may straddle the working day, which
   belongs to `opencode-stack`'s preset validators, and the `fallbacks` map in
   `src/routing.js`.
8. ~~**[#7] Stop holding one model past a saturation it cannot resolve.**~~
   **Done.** `maxConcurrencyHolds` caps the consecutive holds per session and
   budget group, so the chain can advance; a group whose allowance is gone is
   not held at all.
9. ~~**[#7] Bound the wait per provider.**~~ **Done.** `acquireTimeoutMs` and
   `responseTimeoutMs` can be set on a provider entry, so a single-slot
   provider can wait longer than a pool provider, and a provider that answers
   slowly gets its own watchdog.
10. ~~**[#7] Keep test runs out of the live log.**~~ **Done.** `log` is on by
    default only for the default `lockDir`, and `exhausted.json` now drops
    entries whose reset time has passed when it is read.
11. **[#7] Transport failures and endpoint rotation.** ECONNRESET, TLS errors
    and truncated streams are not concurrency problems, and the gate cannot
    release the lease of the request that failed: the `retry` event carries no
    request identity, only the session, the agent and the model. Endpoint
    rotation belongs to the provider configuration, not to the gate.


## Decisions already taken

- The gate stays a separate plugin. oh-my-opencode-slim's
  `backgroundJobs.concurrency` throttles task admission per provider id; the
  gate throttles requests actually in flight, shared per API key. They compose.
- The plugin is listed **before** `oh-my-opencode-slim` in the `plugins` array
  so its retry decision is the one oh-my-opencode-slim reads.
- Routing to another model changes cost and behaviour, so it is opt-in.
