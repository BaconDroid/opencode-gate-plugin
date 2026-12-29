# Plan and handoff: time-windowed preset chains in the gate plugin

Status: planned, not implemented.
Related proposal: https://github.com/alvinunreal/oh-my-opencode-slim/issues/2126
Scope: `opencode-gate-plugin` only. `oh-my-opencode-slim` and the stack config are not modified.

## Objective

Use optional time windows already present on model entries in the active
`oh-my-opencode-slim` preset chain when the gate plugin chooses which model a
session should use. The window changes priority, not availability: an entry
outside its window is moved behind matching entries and remains a fallback.

## Locked decisions

- **Sticky current model (Option A):** once a model is selected and answering,
  leaving its time window does not switch the session. Re-evaluate only when a
  target is needed: a new session, the next fallback after a failure/exhaustion,
  or an existing elastic restoration.
- **Priority, not filter:** entries without `when` and entries whose window
  matches come first in configured order; out-of-window entries follow in their
  original relative order. If no entry matches, preserve the original order.
  Never drop an entry.
- **Stable partition:** ordering only moves entries; it never shuffles entries
  within the matching or non-matching group.
- **Local fallback remains last:** `routing.localFallback` is appended as the
  final resort and must stay after both matching and out-of-window entries.
- **No mid-request switching:** the decision stays in the `prompt` hook before
  the next turn, never in `http.request` or mid-stream.
- **Fail-open on bad schedule data:** an invalid `when` makes that entry behave
  as if it has no window (keep original order) and logs one warning; it must not
  break routing.
- **No hard blocks/defer/wait:** do not hold requests until a window opens.
- **No new dependencies:** use built-in `Intl.DateTimeFormat` for timezone/DST.
- Chains are still read at setup from `routing.configPath`; changing schedules
  requires the same reload/restart as other config changes.

## Config shape

Object entries in an OMO-Slim preset may carry an optional `when`; plain string
and existing `{ id, variant }` entries keep working unchanged:

```json
{
  "id": "opencode-go/deepseek-v4.1-flash",
  "variant": "high",
  "when": {
    "timezone": "America/New_York",
    "days": ["Mon", "Tue", "Wed", "Thu", "Fri"],
    "start": "09:00",
    "end": "17:00"
  }
}
```

Window rules:

- `timezone`: required IANA timezone name (e.g. `America/New_York`).
- `days`: optional list of day names (`Mon`..`Sun`), case-insensitive; omitted
  means every day.
- `start`/`end`: required local `HH:MM` 24-hour clock; start inclusive, end
  exclusive.
- Overnight window when `end <= start` (e.g. `22:00`-`08:00`): `days` names the
  local weekday the window starts; the after-midnight part belongs to that
  start day. `start === end` means the full day on listed days.
- Evaluate the instant in the given timezone so DST changes are handled by
  `Intl`.

## Implementation plan

1. **`src/routing.js`**
   - Extend `readChains` to preserve `variant` and `when` from object entries
     instead of reducing every entry to `entry.id`. Define a small normalized
     entry shape (`{ ref, when? }` or equivalent) and keep public helpers easy
     to test. Existing string entries normalize to no window.
   - Add `isWindowActive(when, now)` with validation, timezone conversion,
     weekday matching, inclusive start/exclusive end, overnight and full-day
     handling. Return true for an absent window; invalid windows should fail
     open and be reported once.
   - Add `orderChain(chain, now)` using a stable partition: matching/unscheduled
     entries first, out-of-window entries after. Keep `localFallback` last.
   - Update `selectModel`, `selectModelWhenExhausted`, `selectHeadModel`, and
     `withLocalFallback` to operate on the ordered chain/entries while keeping
     their existing behavior when no windows are configured. Preserve
     `variant` in switch targets.
2. **`index.js` prompt hook**
   - Keep the existing routing flow and ownership rules unchanged.
   - Compute the time-ordered chain only when the hook needs a target:
     - new session with no current model: first eligible ordered entry;
     - fallback when current provider is saturated/exhausted: first eligible
       ordered entry not already current/unavailable, including out-of-window
       entries after matching ones;
     - existing restoration to a free preferred entry: use the time-ordered
       preferred entry.
   - Do not move a session whose current provider is still usable merely
     because time crossed a window boundary (sticky).
   - Do not displace a user-picked model outside the chain unless its provider
     is exhausted, matching current behavior.
   - Keep `localFallback` after all entries; no separate schedule config.
3. **Tests**
   - `test/routing.test.mjs`: parsing object entries with `when`; timezone and
     DST behavior; overnight windows; weekday filtering; invalid `when`
     fail-open; stable partition order; all-out-of-window original order;
     local fallback stays last.
   - `test/routing-hook.test.mjs`: new session picks the in-window entry;
     session on a healthy entry stays put when its window ends (sticky);
     exhausted/saturated current model falls through to out-of-window entry
     only after matching entries; user-picked model not moved by schedule.
   - Run `npm test` / `node --test "test/*.test.mjs"` and keep existing tests
     passing without weakening them.
4. **Docs**
   - Update `README.md` "Elastic routing" section with the `when` fields and
     semantics.
   - Update `docs/PLAN.md` work item 7 / discounted-hours section to point to
     this implemented behavior and the OMO-Slim proposal #2126.

## Handoff to implementer

You are implementing this in `/root/.local/share/opencode/plugin-src/opencode-gate-plugin`
(the `opencode-gate-plugin` repository). Read `src/routing.js`, `index.js`,
`test/routing.test.mjs`, `test/routing-hook.test.mjs`, `README.md` and
`docs/PLAN.md` first. Follow the locked decisions above exactly; do not modify
`oh-my-opencode-slim` or `opencode-stack` files.

Deliverable:

1. Time-window parsing and stable ordering in `src/routing.js`.
2. Sticky, priority-not-filter behavior wired through the existing `prompt`
   hook in `index.js`, preserving current ownership/local-fallback behavior.
3. Unit and hook tests covering timezone/DST/overnight/invalid-window/sticky/
   fallback/local-fallback cases.
4. README and PLAN updates.
5. Report changed files, exact test command and output, and any unresolved edge
   cases. Do not add dependencies or commit/push unless explicitly asked.
