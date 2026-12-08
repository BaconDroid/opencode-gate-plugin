# opencode-gate-plugin

Client-side concurrency gate for [OpenCode](https://opencode.ai) providers that
cap how many requests may be in flight at once.

Subscription-backed inference endpoints reject the excess immediately instead of
queueing it. AIReiter's Coding Plan, for example, allows **2 concurrent
requests per API key** and answers the third with:

```
HTTP 429
retry-after: 1
{"error":{"code":null,"message":"Too many concurrent requests, at most 2 in flight.",
          "type":"rate_limit_error"}}
```

The cap belongs to the **key**, not to a model. One key is shared by every model
behind it, by every provider definition that uses it, by every session, and by
every OpenCode process on the host. Running three agents in parallel against a
two-slot plan is enough to hit it.

This plugin makes the client wait for a slot instead of getting rejected.

## Install

Add the plugin to `~/.config/opencode/opencode.json`:

```json
{
  "plugins": [
    {
      "package": "https://github.com/BaconDroid/opencode-gate-plugin",
      "options": {
        "providers": {
          "aireiter":           { "concurrency": 2, "group": "aireiter-plan" },
          "aireiter-anthropic": { "concurrency": 2, "group": "aireiter-plan" },
          "opencode-go":        { "concurrency": 2 },
          "commandcode":        { "concurrency": 2 },
          "open-design":        { "concurrency": 10 }
        }
      }
    }
  ]
}
```

Or install from a clone:

```json
{
  "plugins": [
    {
      "package": "/path/to/opencode-gate-plugin",
      "options": { "providers": { "aireiter": { "concurrency": 2 } } }
    }
  ]
}
```

### Deployment-specific limits in a file

OpenCode replaces the whole `plugins` array with the one from the
highest-priority configuration document. A deployment that overlays a general
configuration therefore cannot add a plugin entry, and cannot change the
options of one either, without dropping every other plugin.

`providersFile` exists for that case. The plugin entry stays in the base
configuration and points at a file the deployment owns:

```json
{
  "package": "/root/.local/share/opencode/plugin-src/opencode-gate-plugin",
  "options": {
    "providersFile": "/root/.config/opencode/provider-gates.json",
    "providers": { "opencode-go": { "concurrency": 2 } }
  }
}
```

The file holds the same options, and its entries override the inline ones. A
missing file leaves the inline options in place, so the plugin still loads.

### Two providers, one key

`aireiter` and `aireiter-anthropic` below are two provider definitions that
share one API key. The provider counts them against a single limit, so they
must name the same group:

```json
{
  "providers": {
    "aireiter":           { "concurrency": 2, "group": "aireiter-plan" },
    "aireiter-anthropic": { "concurrency": 2, "group": "aireiter-plan" },
    "opencode-go":        { "concurrency": 2 },
    "commandcode":        { "concurrency": 2 },
    "open-design":        { "concurrency": 10 }
  }
}
```

Give them separate groups and the plugin would let 4 requests through, which the
provider would reject.

### Order relative to oh-my-opencode-slim

List this plugin **before** `oh-my-opencode-slim` in the `plugins` array so its
retry decision is the one oh-my-opencode-slim reads. See
[Compatibility with oh-my-opencode-slim](#compatibility-with-oh-my-opencode-slim).

## Configuration

### `providers`

Provider id to limit. Each provider gets its own limit, so a provider with a
generous quota does not hold back one with a tight quota.

```json
{
  "providers": {
    "aireiter":           { "concurrency": 2, "group": "aireiter-plan" },
    "aireiter-anthropic": { "concurrency": 2, "group": "aireiter-plan" },
    "opencode-go":        { "concurrency": 2 }
  }
}
```

| Field | Meaning |
| --- | --- |
| `concurrency` | Requests that may be in flight for this provider. `0` disables gating for it. |
| `group` | The budget the provider draws from. Optional; defaults to the provider id. |
| `acquireTimeoutMs` | Overrides the global one for this provider. Useful for a provider with one slot, where a long wait is cheaper than an ungated request. |
| `dailyResetUtcOffsetMinutes` | With a daily-quota 402 (`insufficient_quota` / `daily_cost_limit_exceeded`), hold the provider exhausted until the next midnight at this UTC offset instead of the default TTL. QCode resets at 00:00 Beijing: `480`. |
| `responseTimeoutMs` | Overrides the global one for this provider. A provider with a long generation keeps the global watchdog, a slow-answering one gets a shorter leash. |
| `holdReleaseMs` | Overrides the global one for this provider. Use it when one provider needs a post-response hold and the others do not. |

An entry may also stay a bare number, as `"llama.cpp": 1`, when it needs no
overrides.

**Providers that share an API key must share a `group`.** `aireiter` and
`aireiter-anthropic` above use the same key, so they name the same group and
draw from one budget of 2. Give them separate groups and the plugin would
happily let 4 requests through, which the provider would reject.

A provider that is not listed is not gated.

### Other options

| Option | Default | Meaning |
| --- | --- | --- |
| `providersFile` | none | A file holding the same options, read at startup. Its entries override the inline ones. |
| `acquireTimeoutMs` | `120000` | Give up waiting for a slot and send ungated. The provider's own rejection is more informative than a local error, and the bypass is logged. |
| `pollIntervalMs` | `100` | How often a waiting request re-checks for a free slot. |
| `responseTimeoutMs` | `300000` | Longest a response may take to arrive. A request whose response never comes releases its slot after this, so a transport error cannot wedge the gate. |
| `maxHoldMs` | `600000` | Longest a single request may hold a slot, covering the case where the response arrived but its body was never consumed. |
| `lockDir` | `~/.local/state/opencode/opencode-gate-plugin` | Where the cross-process slot locks live. Must be on a filesystem shared by every instance using the key. |
| `logFile` | `gate.log` inside `lockDir` | Activity log. The OpenCode server's stderr is not captured anywhere durable. It follows `lockDir`, so a deployment that moves its locks keeps its log. |
| `log` | `true` for the default `lockDir`, `false` otherwise | Record the gate's activity in `logFile`. A different `lockDir` belongs to a test or a second instance, and its records must not land in the live log, so such a deployment logs only when it asks to. With the log off, nothing is written to the file; the ungated-request records (`timeout`, `unavailable`) and configuration problems still reach stderr. |
| `holdModelOnConcurrencyError` | `true` | Retry a request the provider rejected for concurrency on the same model, instead of letting the fallback chain advance. See below. |
| `concurrencyRetryDelayMs` | `2000` | How long to wait before retrying a request the provider rejected for concurrency. The provider's `Retry-After` wins when it asks for longer. |
| `maxConcurrencyHolds` | `3` | How many concurrency rejections in a row the gate holds one session on one budget group before it stops answering the retry hook. Past the cap the decision is the host's again, and oh-my-opencode-slim absorbs up to its `fallback.maxRetries` further host retries before it switches the session's model - that hand-over is what lets a long saturation make progress. See below. |
| `holdReleaseForRetryAfter` | `false` | Keep the slot for the provider's `Retry-After` after the response ends, in case the provider still counts the finished request as in flight. Capped at 60s and always ended by `maxHoldMs`. Off by default: releasing the instant the body ends has been correct for every provider observed, and holding costs throughput. |
| `holdReleaseMs` | `0` | Keep the slot for this many milliseconds after the response ends, whatever the status and whether or not a `Retry-After` says so, for a provider whose slot is not free the instant the body closes. When both holds apply the longer one wins, and `maxHoldMs` still ends it. |

## How it works

The plugin hooks OpenCode v2's `session.hook("http.request")`, the one point
where every outbound provider request passes.

- **Acquire before sending.** The hook is awaited, so a request that finds the
  provider saturated waits for a slot instead of being rejected upstream.
- **Hold the slot until the body ends.** The provider counts a request as in
  flight for the whole generation, not just until the headers arrive, so the
  slot is released when the response stream finishes or is cancelled.
- **Share the budget across processes.** Slots are directories created with
  `mkdir`, which is atomic, so every OpenCode instance that can see the lock
  directory draws from the same budget. A local semaphore alone would let each
  instance take the full budget.

## Compatibility with oh-my-opencode-slim

[oh-my-opencode-slim](https://github.com/BaconDroid/oh-my-opencode-slim) has its
own fallback chain: when a provider fails, it switches to the next model.

For a rate-limit error, OpenCode's own session retry already decides
`{retry: true, delay}`, and oh-my-opencode-slim's retry hook reads that decision
and absorbs it rather than switching models, up to `fallback.maxRetries` times
per session. A concurrency rejection therefore does not normally advance the
chain.

The plugin still hooks `session.hook("retry")`, for three reasons:

- It **forces** the retry decision when the host had given up. A concurrency
  rejection is a saturated provider, not a broken one, so retrying the same
  model is the right move even when the host's own policy had declined.
- It never shortens a delay the host computed from the provider's
  `Retry-After`. A provider that says "wait 60 seconds" is obeyed.
- It **stops** holding after `maxConcurrencyHolds` rejections in a row for one
  session and one budget group. Holding forever is what turns a long
  saturation into no progress: the request waits for a slot, times out, is sent
  ungated, is rejected, and is held on the same model again, cycle after cycle,
  while oh-my-opencode-slim keeps absorbing the retries it sees. Past the cap
  the hook leaves the decision alone; oh-my-opencode-slim then absorbs up to its
  `fallback.maxRetries` host retries and switches the session's model once that
  budget is spent, on the same rule it applies to any other failing provider.

An exhausted group is never held: its allowance is gone until a known reset
time, so no retry against it can succeed. The hook answers `{retry: false}`
instead, which lets oh-my-opencode-slim switch the session's model in place (it
surfaces the error only when every model in the chain is spent). With that
plugin absent, `retry: false` surfaces the provider's error rather than burning
one request per cycle.

Set `holdModelOnConcurrencyError` to `false` to leave the fallback behaviour
untouched.

Two independent mechanisms cover the same ground:

| | Scope | Controls |
| --- | --- | --- |
| `backgroundJobs.concurrency` | oh-my-opencode-slim | Admission of background tasks, per provider id |
| this plugin | HTTP layer | Requests actually in flight, per provider id and shared per API key |

They compose: the admission limit keeps the queue short, the gate keeps the
provider's quota intact.

### Ordering

Hook callbacks run in plugin registration order, which follows the order of the
`plugins` array in the OpenCode config. Listing this plugin **before**
`oh-my-opencode-slim` means its retry decision is the one oh-my-opencode-slim
sees, which is the behaviour described above. The plugin works either way; the
ordering only decides who gets the last word on the delay.

## Elastic routing

With `routing` enabled, a request whose provider is saturated goes to the next
model in the agent's chain instead of waiting for a slot. When the provider
frees up, the next request goes back to the head of the chain.

```json
{
  "providers": {
    "aireiter":           { "concurrency": 2, "group": "aireiter-plan" },
    "aireiter-anthropic": { "concurrency": 2, "group": "aireiter-plan" },
    "opencode-go":        { "concurrency": 2 },
    "commandcode":        { "concurrency": 2 },
    "open-design":        { "concurrency": 10 },
    "llama.cpp":          { "concurrency": 1 }
  },
  "routing": {
    "enabled": true,
    "configPath": "/root/.config/opencode/oh-my-opencode-slim.json",
    "localFallback": "llama.cpp/qwen3.6-35b-a3b"
  }
}
```

A provider in `providers` must be there even when it is only a fallback: the
gate needs its limit to know whether it is busy.

The chains come from oh-my-opencode-slim's configuration, so the two plugins
have to agree on where that file lives.

### What it does

- **Walks the chain from the head, every time.** A provider that was skipped
  because it was busy is picked again as soon as it is free. The routing is
  elastic, not a one-way descent.
- **Leaves a model it did not choose alone.** A session on a model outside the
  agent's chain - the local model, or any model picked with `/model` - is not
  pulled back to the head. The plugin only intervenes when that model's provider
  has run out of allowance, and it returns the session to that model as soon as
  the provider can answer again. A busy provider is not enough: its slot frees
  in a moment, and waiting is what the gate is for. Without this rule the chain
  head wins every prompt, which makes a hand-picked model unusable.
- **Skips a provider whose allowance is exhausted.** A saturated provider
  answers again once it has a slot; an exhausted one cannot answer at all
  until its quota resets, so it is left out of the rotation until then. The
  reset time is read from the provider's own message when it gives one.
- **Skips the whole budget group.** The exhaustion is recorded against the
  group, not the provider that answered, because two provider ids on one key
  and one plan share one allowance.
- **Falls back to a local model.** `routing.localFallback` names a model that
  is appended to every chain as the last resort. A local model has no quota and
  no account, so it is what is left when every hosted subscription is busy or
  empty. An agent the preset does not name has no chain, and it gets the local
  model too: that is the one place the fallback is reached on exhaustion alone,
  because a single busy provider is worth waiting for and a single local slot is
  not worth taking early.
- **Shares what it learned.** The exhausted state is written to a file under
  `lockDir`, so another OpenCode instance on the same key does not walk into a
  subscription that is already known to be empty.

### The decision is made before the model is resolved

The routing decision happens in the `prompt` hook, which fires when a prompt
is submitted. That is the only point where the session's model can still be
changed: `ctx.session.switchModel` writes the session record, and the model a
turn uses is read from that record when the turn starts. By the time the
`http.request` hook fires, the request body has already been built for the
model that was chosen.

A session that has not run yet carries no agent, and the runner picks the
default agent for it. The plugin makes the same choice, so the chain it
consults is the one the runner will use.

### What it does not do

- It does not change the model of a request that is already in flight.
- It cannot **refuse** to send a request. OpenCode's `http.request` hook lets a
  plugin replace the `Request` but not veto the call, so a request that timed out
  waiting for a slot still leaves the process, ungated and logged. The gate's
  leverage over an exhausted or saturated provider is at the next `retry`, not at
  the send.
- It does not override a model the user picked unless that model's provider has
  run out of allowance; that is the only reason a session is moved off it.
- It does not reorder the chain, and it does not change which models are in
  it. That is oh-my-opencode-slim's configuration to decide.

The full picture, including what was measured, is in
[docs/PLAN.md](docs/PLAN.md).

## Reading the log

```
setup limits: aireiter->aireiter-plan(2), aireiter-anthropic->aireiter-plan(2), opencode-go->opencode-go(4) ...
wait aireiter: waiting for a free slot (local=2/2) for ses_9f21c4 (orchestrator) kind=primary
acquired aireiter waited=14692ms for ses_9f21c4 (orchestrator) kind=primary
response aireiter status=429 for ses_9f21c4 (orchestrator)
hold aireiter: concurrency rejection 1/3, retrying the same model in 2000ms for ses_9f21c4 (orchestrator)
release aireiter: abandoning the hold after 4 concurrency rejections for group "aireiter-plan" for ses_9f21c4 (orchestrator), leaving the chain to advance
exhausted open-design: not retrying for ses_9f21c4 (orchestrator), the group's allowance is gone until 2026-11-29T00:00:00.000Z
watchdog aireiter released a request with no response for ses_9f21c4 (orchestrator)
route ses_9f21c4 (orchestrator): routing aireiter/mimo-v2.6-flash -> aireiter/gpt-6.1-terra
route ses_9f21c4: routing aireiter/gpt-6.1-terra -> llama.cpp/qwen3.6-35b-a3b, back to the model it displaced
```

A `route` line that ends with `back to the model it displaced` is the plugin
returning the session to the model the user chose, once that model's provider
can answer again.

`waited=` is how long a request queued before it was allowed to go out. Long
waits mean the budget is saturated, which is the gate doing its job rather than
the provider rejecting requests.

Each line names the session and its agent, because a slot is held by a session
rather than by a provider, and the long pole is a fact about an agent: a fixer
turn that streams for two minutes blocks the same budget an explorer turn uses
for one.

A held slot also records who holds it, under
`<lockDir>/<group>/slot-<n>/owner`:

```json
{ "pid": 4021, "sessionID": "ses_9f21c4", "agent": "orchestrator", "providerID": "aireiter", "kind": "primary", "since": 1795368008350 }
```

The slot directory is the only state a waiter needs, so the gate keeps that file
diagnostic: an operator can answer "who is holding this slot" by reading it,
without a running process to ask.

## Asking the gate what it is doing

`scripts/gate-status.mjs` reads the same state and answers in one command:

```console
$ node scripts/gate-status.mjs
gate: healthy - 1 slot is held, all younger than the 300s watchdog window
lock dir: /root/.local/state/opencode/opencode-gate-plugin
log: /root/.local/state/opencode/opencode-gate-plugin/gate.log

aireiter-plan: 1 of 2 slots held
  slot-0  12s  session ses_9f21c4 agent orchestrator
commandcode: 0 of 4 slots held
llama.cpp: 0 of 1 slots held
opencode-go: 0 of 4 slots held

allowance exhausted:
  opencode-go  returns 2026-12-07T23:15:15.838Z (in 1314732s)
```

The first line is the verdict, and it is what `--doctor` prints on its own. The
exit status is 0 when healthy and 1 when degraded, so it can gate a check.

The conditions that make it degraded, each named in the verdict:

| Condition | What it means |
| --- | --- |
| the lock directory is missing, is not a directory, or is not writable | the gate cannot coordinate at all, so every request goes out ungated |
| a held slot is older than `responseTimeoutMs` | a leak the watchdog has not reaped |
| the log's latest `timeout`, `unavailable` or `watchdog` record is recent | a request was not protected by the gate |

The last one is a recency window, 10 minutes by default, because those records
are also written by runs that are simply cancelled: a stream that is torn down
never drains its body. `--recent-ms` moves the window.

The script only reads. A missing log, a truncated `exhausted.json`, an
unreadable owner file and a half-written log line are reported rather than
treated as errors. The configured limits come from the log's own
`setup limits:` record, because OpenCode's configuration is not readable from a
separate process; when the log has no such record they print as `?`.

`--json` emits the same data, and `--lock-dir` and `--log` point it at another
instance.

## Sizing

A typical agent turn takes about 9 seconds on a small model, so a budget of two
drains roughly one request every 4.5 seconds. Six concurrent sessions against
that budget queue in waves of two, which produces waits of tens of seconds.

That is the arithmetic of the plan, not a defect in the gate. Raising
`concurrency` above the provider's real limit only moves the rejections
upstream. When the plan itself is the constraint, raise the plan.

## License

MIT
