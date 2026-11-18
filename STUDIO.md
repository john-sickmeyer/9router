# Studio fork

This branch preserves explicit speed and reasoning choices while rotating between eligible accounts. The dashboard's **Studio controls** page builds model names and shows the final outbound controls and provider confirmations. The core upstream project is `decolua/9router`, branch `master`; custom releases come from `john-sickmeyer/9router`, branch `studio`.

## Choose controls

Use the native request fields where the client exposes them:

| Provider | Speed | Effort |
|---|---|---|
| Codex | `service_tier: "fast"` (sent as `priority`), `"ultrafast"`, or `"default"` | `reasoning.effort` or `reasoning_effort` |
| OpenAI API | Standard explicitly sends `default`; Fast sends `priority`; Sol/Astra Ultrafast sends `ultrafast` | Model-specific effort, including exact `max` |
| Claude | Standard; Fast is disabled on this Studio | `output_config.effort` |

Clients without separate speed controls can enter a custom model alias:

```
cx/gpt-6-astra@ultrafast(max)
cx/gpt-6.1-sol@fast(high)
cx/gpt-6.2-sol@standard(max)
cx/gpt-6-sol@standard(max)
cc/claude-opus-5-5@standard(xhigh)
```

An alias without parentheses selects speed while leaving effort to the client's request. This is useful with `/effort`. An alias with parentheses pins effort: a conflicting client field returns HTTP 400. Unsupported effort is rejected rather than reduced. Claude does not have an Ultrafast mode.

**Ultra effort is not an API reasoning level.** It enables orchestration in a compatible Codex runtime, which [resolves it to the model's ordinary inference effort](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models/reasoning_effort.rs). Select that mode in the native client; 9Router cannot create the client-side orchestration merely by forwarding the word `ultra`. Raw Ultra effort and aliases such as `(ultra)` return an explanatory 400. For these router aliases, GPT-6 efforts are Low, Medium, High, Xhigh, and Max. **Ultrafast speed works independently of this distinction.**

All Studio Codex OAuth accounts use the $500 Pro plan and support Standard, Fast and Ultrafast. The account capability split and its six-hour refresh gate have been removed. Old capability records no longer restrict account selection, and accelerated requests do not fetch per-account capability catalogs. Real quota, capacity, authentication and model locks still govern availability; account switching preserves the requested speed and effort. The same twelve speed aliases remain available in official Happier.

Claude Fast spends extra-usage credits immediately, so it is disabled by default. Native Fast fields and saved Fast aliases return a clear 400 before inference. The transport support remains available only for an operator who deliberately starts a worker with `STUDIO_CLAUDE_FAST_ENABLED=1`; ordinary Studio activation does not set that flag.

## Happier model discovery

Studio activation sets `STUDIO_CURATED_CATALOG=1`. `/v1/models` advertises GPT-6.1 Sol, GPT-6 Astra, GPT-6.2 Sol, and GPT-6.2 Astra in three speed variants each, plus Claude Opus 5.5 and Claude Fable 5.2. The Codex labels are the base name, the base name plus **Fast**, and the base name plus **Ultrafast**. Their IDs explicitly end in `@standard`, `@fast`, and `@ultrafast`. Each alias selects only speed; effort remains independent in Happier's Thinking selector. No effort permutations are advertised.

Requests bearing `anthropic-version` receive only the two Claude models with Anthropic-compatible `display_name` and `capabilities.effort` metadata. API-key access restrictions still apply, including to individual speed aliases. This controls discovery, not routing: older sessions and explicit model aliases remain supported. Provider capacity and account switching are handled at request time; unavailable accelerated capacity never silently becomes Standard.

Happier's Codex picker uses Codex `model/list`, not `/v1/models`. Generate a matching native catalog with `python3 scripts/studio-codex-catalog.py VERSION /absolute/path/models.json`, then reference it with `model_catalog_json` in the Codex configuration used by the Happier profile. The generator clones the matching release's full model instructions, tools, context and effort metadata for all twelve aliases. Until the upstream catalog adds GPT-6.2 rows, it clones the corresponding GPT-6.1 Sol and GPT-6 Astra metadata while preserving the GPT-6.2 IDs. Only identity/display fields and the independent speed controls change: the alias owns speed, so a second speed toggle is not exposed. Set the isolated profile's default model to `gpt-6.1-sol@standard`. Regenerate after upgrading the Codex CLI, and refresh Happier's model list. Existing sessions may retain their original selection.

The picker also includes **Kimi K3.1 Pro** and **Kimi K3.1 Pro Highspeed** through
the `moonshot/` API Platform connection. Kimi Thinking offers Low, High and Max;
Highspeed is a distinct model ID, not an OpenAI service tier. The native catalog
generator uses the matching CLI's standard function/custom-tool contract for
these models, disables Lite/code-only and hosted OpenAI tool features, and keeps
the agent/tool instructions with an accurate Kimi identity. Both K3.1 variants
completed live Codex tool loops; Highspeed also executed a freeform apply_patch
round trip. Kimi runs through Responses-to-Chat translation, so begin a new
session when changing between OpenAI and Kimi: OpenAI encrypted reasoning and
account-scoped tools are not established as portable to Moonshot. The curated
Anthropic catalog continues to contain only Claude models.

This uses the stock Happier apps and their existing model/Thinking picker. It requires no Happier fork or custom iPhone distribution. Validate selections through an actual Happier session and the Studio outbound audit. Do not infer runtime support from a model label alone. Refresh the model list or start a new session after installing a generated native catalog; already-running Codex app servers may retain their original catalog.

Claude discovery uses canonical model IDs so the runtime's reported ID matches the picker row. In curated mode those two canonical IDs resolve to the Claude OAuth account pool; explicit operator aliases take precedence. To keep Claude's running-session SDK catalog equally small, configure its user-level `modelPicker` with `replaceBuiltInOptions: true` and two `options` rows (`model`/`label`) for `claude-opus-5-5` and `claude-fable-5-1`. This is a display preference; it does not restrict subagent routing as `availableModels` would.

## Account switching and verification

### OpenAI API credits first, then Codex, then paid usage

Studio activation enables `STUDIO_OPENAI_POOL_ENABLED=1`. The bare Happier
aliases for the four Sol/Astra families route in this order, keeping the exact
model, speed and effort at every step:

1. **API credits:** active OpenAI API keys whose recorded grants are not used up.
2. **Codex OAuth** subscriptions. For Ultrafast, accounts not measured slow come first.
3. **API paid usage:** API keys whose grants are used up and that the operator
   marked **Continue on paid usage after credits are used** in Studio controls →
   OpenAI API grant balances.
4. For Ultrafast only, Codex accounts measured slow, as the last resort.

An account is out of credits when its recorded grants (expired grants counted as
spent first) minus the larger of OpenAI's last Costs API total and 9Router's own
recorded cost reaches zero. 9Router's cost is live; OpenAI's lags. Accounts with
no admin key or no grants have no estimate and stay in step 1 until OpenAI
refuses them, as before. A depleted account that is not marked is never routed.
Marking an account also reopens one billing-blocked retry. Paid usage works only
if that OpenAI organization accepts paid requests; the switch does not change
OpenAI billing, Auto Recharge or spending limits. Responses carry
`x-9router-route-stage` (`api-credits`, `codex`, `api-paid-usage`,
`codex-slow-ultrafast`), and Studio controls audit rows carry `routeStage`. Explicit
`cx/...`, `codex/...` and `openai/...` routes remain provider-specific diagnostics.
Access granted to a pooled alias permits its members through that pool, like a
Combo; it does not grant direct access to those members. Proxy Pools configure
network egress and are unrelated to this account policy.

The router does not know the remaining credit balance or expiration date.
`GET /models` confirms model visibility only; successful inference proves current
capacity. Recognized exhausted-credit and spend-limit errors persist in the
connection's `studioBillingState`, so later turns skip that key, including after
a worker restart. Ordinary rate limits honor `Retry-After`. Model/tier eligibility
failures have scoped six-hour cooldowns; malformed requests are returned directly.
Restored credits require **Retry API after restoring credits** in Studio controls.
Only one concurrent request probes a reopened key; success restores API priority,
another billing failure suspends it again. Credential tests do not clear billing
suspension. A crashed recovery probe can be retried after its ten-minute lease.
No background paid inference, purchases, Auto Recharge changes or spending-limit
changes are performed. Keep Auto Recharge off in the OpenAI console as intended.

Pooled Responses use complete history and `store:false`. Leading Lite tool
declarations move to public Responses' top-level `tools` without changing tool
definitions. In-conversation tool changes stay on Codex. Stored response IDs,
item references, account-scoped files/vector stores/containers require an explicit
provider route. All reasoning, tool history, images and assistant phase are
preserved, including the existing verified-lossless Headroom path. Two-way live
OAuth/API continuation with encrypted reasoning and a tool loop passed on
2026-10-30; this is not a guarantee that future opaque state formats are portable.
An incompatible encrypted-state response can fall back intact before output;
the router never removes that state to make a request work. A stream is never
replayed after reasoning, tool or text output starts, even for a JSON client.

Studio controls and response headers identify the serving provider and fallback
reason. Attempts share one audit request ID. Sent controls remain separate from
provider-confirmed speed/effort. An API response reporting Standard after a Fast
request retains useful output and displays unconfirmed speed. API availability
refreshes on demand every six hours; failed reads retain last-known metadata but
exclude stale accounts until refreshed. Reviewed model semantics are versioned
separately from availability; the dashboard warns after 30 days without review.
The current API catalog adds Sol, Astra, Terra and Luna with per-model reasoning
levels; the four curated Sol/Astra families receive the three-speed picker. The pooled catalog
advertises a compatible 272K context, retaining the native CLI's full instructions
and tools. Regenerate the native catalog for the installed CLI after upgrades.

#### Grant balances (admin keys)

Each OpenAI API connection is its own organization. In **Studio controls → OpenAI
API grant balances**, add that organization's admin key (`sk-admin-…`) and the
grants it received (amount, date, optional expiry). The key is verified with one
read-only `GET /v1/organization/projects` and stored on that connection, separate
from its inference key. It is sent only directly to `api.openai.com` with
certificate verification enforced (no proxy pool, relay, or insecure-TLS retry),
never used for inference, never carried in inference credentials, and never
returned by any dashboard API; responses carry only a `sk-admin-…1234` hint. The
check also reports whether that organization lists the connection's API key, and
the dashboard warns if it does not or if the API key later changes. Note that the
full database export in Settings includes it, as it already includes inference keys.

OpenAI's admin API cannot read grant balances (`/v1/dashboard/billing/credit_grants`
is browser-session only), so the balance is the entered grants minus
`GET /v1/organization/costs` since UTC midnight of the earliest grant date (OpenAI
reports costs in UTC days, so in US time zones this begins the evening before). That
read is free, cached for 15 minutes, refreshed once per dashboard visit or with
**Refresh balances**, and shown next to 9Router's own recorded cost for the same
window. `/api/studio` returns only cached values, so release health checks never
contact OpenAI. Balances are informational: routing still runs each account until
OpenAI refuses it, and a positive balance never reopens a billing-blocked key.
Covered by `studio-openai-admin-balance.test.js`.

`studio-openai-pool.test.js` exercises actual handlers/executors with synthetic
HTTP responses; `studio-provider-health.test.js` also checks persisted SQLite
billing state. Both run in the hourly updater's required `test:studio` gate.
Provider billing and metadata warnings appear in the existing dashboard health
surface. Native OpenAI uses Responses for modern reasoning/tool workflows while
retaining Chat Completions for legacy models.

Reviewed against official OpenAI documentation:
[model guide](https://developers.openai.com/api/docs/guides/latest-model),
[error codes](https://developers.openai.com/api/docs/guides/error-codes),
[conversation state](https://developers.openai.com/api/docs/guides/conversation-state),
[Fast](https://developers.openai.com/api/docs/guides/fast-mode), and
[Ultrafast](https://developers.openai.com/api/docs/guides/ultrafast-mode).

### Kimi API Platform and Kimi Code

Use **Kimi API Platform** for pay-as-you-go keys from `platform.kimi.ai` or
`platform.moonshot.ai`. It uses `https://api.moonshot.ai/v1` with Bearer auth.
**Kimi Code** remains the separate subscription/OAuth provider; its credentials
and model IDs are not interchangeable with Platform keys. Existing `kimi/`,
`kimi-coding/`, and `kmc/` routing remains on Code.

Platform models use the `moonshot/` prefix, for example
`moonshot/kimi-k3.1-pro` or `moonshot/kimi-k3.1-pro-highspeed(low)`. The current
Platform catalog includes K3.1 Pro, its Highspeed variant, K3, K2.7 Code, its
Highspeed variant, and K2.6. The connection's models endpoint also retrieves the
live catalog. K3 supports Low, High, and Max; automatic effort leaves the API's
default Max intact. Unsupported efforts and disabled thinking return 400.
K3 sampling settings are fixed by the API, so the router omits client sampling
overrides and translates `max_tokens` to `max_completion_tokens`.

Adding/testing a Platform key uses authenticated `GET /models`, with no paid
completion probe. Rate limits and server failures are reported separately from
rejected keys. Usage displays available USD credits from `/users/me/balance`;
it does not infer credit expiry. The Studio regression suite exercises these
routes and the actual inference handler/executor so upstream updates must
preserve the split. This does not alter the curated Happier model catalog.

Verified 2026-10-30 against the live Platform model API, the
[K3 Platform guide](https://platform.kimi.ai/docs/guide/kimi-k3-quickstart), and
the [Kimi Code platform comparison](https://www.kimi.com/code/docs/).

### Capacity and fallback

The normal 9Router account strategy remains available. With fill-first, a quota/rate/capacity failure locks that account/model and retries the next eligible account with the same conversation, model, speed, and effort. Accelerated requests never fall back to Standard. Once output has started, interrupted streams fail visibly; they are not replayed automatically because replaying tool calls can duplicate effects.

Provider reset times and `Retry-After` are honored without shortening weekly limits to a few minutes. After a Claude 429, a bounded, cached quota lookup distinguishes session/weekly account limits from model-specific limits. Exhausted account-wide windows exclude all models until reset; quota lookup failures retain ordinary backoff and fallback. Available paid extra usage is not treated as exhausted included quota. Connection tests validate credentials separately from capacity: they retain active quota locks and report a warning, and Claude tests also check its usage windows. The dashboard shows **rate limited** while blocked and **retry ready** after cooldown expires; only successful inference confirms recovery. A request that started before a newer error cannot erase that error when it finishes.

Codex usage resets made outside 9Router are discovered when a request finds its eligible accounts locked. This performs read-only quota checks with the existing five-second diagnostic deadline, deduplicated for five minutes per unchanged failure. Manual usage refresh and successful reset-credit operations reconcile immediately. Only explicit available quota windows clear proven usage-limit locks; capacity/authentication errors, other quota families and newer concurrent failures remain intact. Old records with multiple locks and no per-lock provenance remain conservative. These checks do not consume reset credits or run inference.

Claude quota resets also reconcile stored locks. A reset made in 9Router forces a fresh usage read after any older in-flight lookup; manual usage refresh reconciles immediately. Normal requests recheck locked accounts at most every five minutes, in the background while another account is available and within a five-second deadline when the pool is blocked. New quota locks record the window that caused them; legacy locks must match a live quota window's reset timestamp. Recovery requires explicit available quota and retains unrelated authentication/capacity locks, exhausted windows, and newer concurrent failures. Missing or failed usage reads never clear a lock. All-account Claude errors describe current pool unavailability rather than copying an unrelated historical account error.

`x-9router-request-id` identifies the request in Studio controls. The audit distinguishes **sent** controls from **reported** controls. Effort is checked in the final outbound body; when the provider echoes effort it must match. An absent provider echo is shown as absent, not inferred. The native Codex model/tier routing header is also generated from the final request, after custom header overrides.

Codex's ChatGPT endpoint can return `service_tier: default` for accelerated requests. This also occurs outside 9Router and has been [reported upstream](https://github.com/openai/codex/issues/32191) and [measured by another gateway user](https://github.com/yetone/magpie/issues/3077). In that case, useful output is preserved and the audit explicitly says **served speed unconfirmed**. It never rewrites the provider's report or claims the billed tier. A conflicting explicit accelerated tier still fails. Claude Fast requires `usage.speed: fast` before successful completion.

The audit stores only request IDs, account IDs, model/control metadata, status, and timestamps at `~/.9router/studio-controls.jsonl` (0600, rotates at 5 MiB with one previous file). It excludes prompts, model output, tools, and credentials. Existing upstream request-history settings remain separate.

Once a valid completion frame has been received, a subsequent upstream socket reset or abort closes the stream without replacing the completed audit with a failure. Resets before completion and explicit malformed or conflicting protocol frames still fail. The provider's reported tier remains unchanged, including `default` for an unconfirmed accelerated response.

The fork does not add native Codex/Claude app features to Happier or make Happier's picker render a new control automatically. Refresh its model list or enter the custom alias. Client-level UI behavior needs a real client session check.

## Service layout

On the Studio:

- Source: `~/Library/Application Support/9router-studio/source`
- Immutable builds: `~/Library/Application Support/9router-studio/releases/<commit>`
- Active build: `~/Library/Application Support/9router-studio/current`
- Data: `~/.9router` (outside Dropbox/Google Drive)
- Listener: `127.0.0.1:20128`
- LaunchAgent: `com.sickmeyer.9router-studio`
- Log: `~/Library/Logs/9router-studio.log`
- Backups/activation receipts: under the service directory

The LaunchAgent restarts a crashed process and works while the logged-in desktop is locked. After a reboot, macOS/FileVault may require login/unlock before a user LaunchAgent can run.

The old stock autostart and watchdog plists are retained with `.studio-disabled` suffixes. They must stay disabled: the old watchdog restarts the globally installed stock package. The global npm package is retained for recovery.

From the laptop, a tunnel keeps the dashboard private:

```sh
ssh -N -L 20128:127.0.0.1:20128 mac-studio
```

Then open `http://127.0.0.1:20128/dashboard/studio` and use the existing dashboard login. Tailscale supplies the encrypted network path; SSH supplies authentication and forwarding.

## Automatic upstream updates

The Studio runs `scripts/studio-autoupdate.py` hourly through the user LaunchAgent `com.sickmeyer.9router-autoupdate`, and once when that agent loads. It runs independently of the laptop, Codex, and Happier. The logged-in Studio may be locked. A sleeping/offline Studio catches up after it wakes/reconnects; a full Mac restart still requires the normal macOS login before user LaunchAgents can run. Updates restart **9Router**, not macOS.

The updater follows stable `vMAJOR.MINOR.PATCH` tags on `decolua/9router`'s `master`, verifies the tag's package version, and pins the exact commit. It ignores prerelease tags. GitHub's latest-release record is not the release source because it can lag the project's version tags. It never force-updates a fetched tag, resets the fork, or force-pushes.

For a new version it:

1. Merges into a private candidate worktree based on the exact deployed `studio` commit. The fork's speed, effort, catalog, and account-switching changes stay in Git history.
2. If upstream changed dependency manifests, resolves and commits the corresponding lockfiles inside the candidate, without running install scripts during resolution. Then installs locked dependencies, runs `test:studio`, and builds with a temporary data directory. A conflict, dependency-resolution failure, failed test, or build error leaves the live release intact.
3. Boots the candidate on an unused loopback port with an empty temporary database. Checks cover both model catalogs, Claude effort metadata, dashboard/auth, disabled Claude Fast, blocked stock updater, and maintenance admission. This uses no real account credentials or paid inference.
4. Closes admission and waits up to ten minutes for actual HTTP inference responses to finish or disconnect, including uploads and non-chat inference. Provider completion alone does not end transport tracking. If traffic does not drain, the live worker reopens and the validated candidate is reused on the next hourly check. Legacy workers without transport tracking require a verified manual migration if audit entries remain pending. No requests are cleared by age or forcibly interrupted.
5. Backs up SQLite, changes the immutable release symlink, restarts the service, and checks the served revision, catalog, efforts, Claude Fast restriction, and unchanged account identities before reopening traffic. Failed activation restores the previous code and database. A journal allows the next run to recover an interrupted activation.
6. Pushes the successful merge to `origin/studio` using a repository-scoped deploy key, then fast-forwards the source checkout. A network failure after activation is retried without restarting the working release. Independently changed source/remote branches require reconciliation; they are never overwritten.

Failed tests/builds retry after six hours, or immediately when the deployed fork or upstream version changes. Merge conflicts record the conflicting paths with status `needs-resolution`; the same merge is not repeated until its base or upstream revision changes. A temporary lock or busy-worker deferral is recorded separately in `deferredReason`, preserving the underlying `lastFailure` and error. Merge conflicts and incompatible upstream changes may still need a code fix; automation preserves the last working release while those are unresolved. The regression suite verifies controls and simulated account fallback, but cannot promise a provider's throughput or prevent external API changes.

State and logs are in `~/Library/Application Support/9router-studio/autoupdate/`: `status.json`, `run-*.log`, `candidate.log`, and `launchd.log`. The candidate worktree is disposable and replaced only by this updater; immutable releases and database backups are retained. The deploy key is confined to this repository and its private half stays on the Studio. GitHub's published SSH host keys are pinned in that directory's `known_hosts`.

The dashboard shows update warnings across all pages, with the latest checked tag, check time, failure details, and conflict paths in **Studio controls**. A check older than three hours is stale. Short maintenance pauses and ordinary drain deferrals remain visible; pauses longer than two hours and deferrals longer than six hours require attention. The status endpoint is dashboard-authenticated and reads only selected update metadata.

An independent LaunchAgent, `com.sickmeyer.9router-update-watchdog`, checks every 15 minutes and on login. If checks have stopped, it starts the existing updater again (or reloads its verified LaunchAgent). It never kills a running updater, bypasses its lock, removes a pause marker, or interrupts inference. A merge conflict, validation failure, forgotten pause, or unresolved scheduler issue triggers a local macOS notification, deduplicated for 24 hours while the same issue persists. Notification delivery depends on macOS notification settings; failures are recorded in `autoupdate/watchdog.json`, and dashboard warnings remain available. Watchdog state/logs are `watchdog.json` and `watchdog.log` in the same directory.

Initial installation, after the committed source has been tested and deployed:

```sh
cd "$HOME/Library/Application Support/9router-studio/source"
python3 scripts/studio-autoupdate.py --install
python3 scripts/studio-update-watchdog.py --install
```

Run a check immediately with `python3 scripts/studio-autoupdate.py`. An exclusive lock prevents overlapping checks. To pause checks for manual maintenance, create `autoupdate/paused` under the service directory; remove that file to resume. This does not interrupt an update already running: wait for that run to finish before changing the source or live release.

This schedule upgrades only the 9Router fork. It does not upgrade Happier, Codex, or Claude Code, and does not alter their native model catalogs/configurations. Review and regenerate the Codex native catalog separately when upgrading its CLI.

## Manual upstream review and recovery

Never run the stock npm updater against this service. The dashboard update action is disabled in the fork. Do not reset `studio` to upstream's branch. Merge upstream changes into a candidate instead:

```sh
cd "$HOME/Library/Application Support/9router-studio/source"
bash scripts/studio-update.sh
```

This fetches both remotes, creates an isolated worktree/branch from `origin/studio`, merges `upstream/master`, and runs the pinned dependency install, regression checks, and production build. Conflicts stop the process. Nothing in the running service changes. If upstream changes package manifests, deliberately regenerate/review lockfiles; `npm ci` must not silently resolve new dependency versions.

Review the candidate diff, resolve failures, push its branch, and open a PR into `studio`. Merge only after review. Then fast-forward the source checkout to the reviewed `origin/studio`, install/build, and stage the exact commit:

```sh
git switch studio
git pull --ff-only origin studio
npm ci --no-audit --no-fund
npm --prefix tests ci --no-audit --no-fund
npm --prefix tests run test:studio
bash scripts/studio-build.sh
python3 scripts/studio-release.py stage .
python3 scripts/studio-release.py activate FULL_40_CHARACTER_COMMIT_SHA
```

The build wrapper verifies that the source stays clean and on the same commit throughout the build. Staging refuses an old build from another revision. Before activation, validate the staged build on an unused loopback port with an isolated data directory. Use credential-free health tests first. Do not run two copies of the same refresh token through independent refresh schedulers.

Activation puts the running fork into maintenance mode, waits up to ten minutes for active HTTP inference responses, makes a consistent SQLite backup, switches the build symlink, restarts only its LaunchAgent, and verifies the new release and Studio contract. `/api/studio` exposes the transport count separately from provider audit entries, and deployment rejects malformed transport status. Failure restores the prior build and pre-activation database before reopening traffic. A timeout leaves the running release unchanged. The first migration uses the explicit `--migrate-stock` flag because stock 9Router lacks this maintenance endpoint.

For a later code rollback, activate the previous full SHA recorded in `last-activation.json` using the same command. This preserves current data and makes another backup. Database schema rollback across incompatible upstream migrations requires stopping the service and restoring the matching saved SQLite backup; do not restore a live database or discard refreshed credentials without review.

## Checks

`npm --prefix tests run test:studio` covers request/alias validation, both Responses and Chat input paths, account rotation after a simulated 429, all-account speed selection, tool-stream preservation, speed/effort mismatch, incomplete streams, and existing Codex/access-control regressions. Python tests use real temporary Git repositories to exercise merge/publish, conflicts, prerelease exclusion, failed validation, busy deferral/reuse, publication retry, and overlap protection. Separate SQLite recovery tests verify code/database rollback and retained maintenance if recovery is unhealthy. Live account selection and tiny provider requests are separate acceptance checks; timing alone does not prove a speed tier.

Sources: [Codex speed](https://learn.chatgpt.com/docs/agent-configuration/speed), [Claude Fast](https://platform.claude.com/docs/en/build-with-claude/fast-mode), [Claude effort](https://platform.claude.com/docs/en/build-with-claude/effort).

## Ultrafast delivery on the Studio

The Quota tracker displays each Codex connection's live Ultrafast generation rate, model, active requests, latest GPT-6.2 Sol Light ping, and routing order (On, Last resort, or Manually off). It refreshes locally every five seconds. Live TPS uses the streamed answer text after the first content-bearing read. Short, buffered, tool-interleaved, and backpressured responses carry a measurement reason. The account-specific speed log is `studio-ultrafast.jsonl` in the 9Router data directory, with the latest three rotated files. Entries include UTC time, IDs, model, requested controls, and measurements.

Qualification uses the same fresh GPT-6.2 Sol, Light (`low`), Ultrafast request on every eligible connection. The 384-number answer must match exactly. Two independent tests at or above 150 reference tokens/s qualify a connection. Two at or below 85 mark it slow. Intermediate speeds, upstream limits, and transport errors cannot establish a passing or failing speed. Mid-stream TPS is visible on the active request and in the log. A completed slow measurable response returns the connection to checking until the controlled check.

**Speed only orders accounts.** Since 2026-11-18 no connection is switched off for speed, and Ultrafast is never refused for speed. Qualified connections go first, then untested or checking ones, and connections measured slow go last (after API paid usage when routed through the shared aliases). If speed data cannot be read, normal account order is used. Connections the earlier policy switched off (marked `studioUltrafastAutoOff`) are reopened once per worker start when their identity still matches; manually disabled connections stay off. Observe mode ignores speed entirely.

A passing test is fresh for 30 minutes. The scheduler starts rechecking at 28 minutes and gives live requests priority. It waits for a quiet connection, yields a running diagnostic if traffic arrives, and probes one account at a time. A slow connection is rechecked after 5 minutes, backing off to 30 minutes. Probes never run on API accounts whose credits are used up.

Codex keeps the last 1% of its reported subscription windows available for speed diagnostics. A remainder at or below 1% in any applicable window blocks every ordinary Codex speed tier, including pinned continuation requests. 9Router routes to another eligible connection or returns a retryable 503. It records quota headers from live inference and refreshes account-specific usage in the background. Near the cutoff it requires a recent reading and separates admissions. Only fresh complete quota evidence above 1% in every applicable window releases a hold. Some plans report a single seven-day window. Existing streams can finish. At zero, controlled pings require available funded usage credits and remain subject to provider cooldowns. Manually disabled connections stay off. The Quota tracker shows the applicable remainders and distinguishes a quota hold from a speed suspension.

## Local LLM

The Studio Local LLM backend uses the existing Kimi Code ACP runtime with an isolated home and only the local DeepSeek model. 9Router routes `local/deepseek-v4.1-flash-native` to oMLX over a launchd-managed private SSH tunnel on loopback port 18000. The checkpoint, Engram offload and MTP stay on the 512GB Studio. The picker exposes Off, Low, High and Max; the native encoder maps the three enabled efforts to 50, 75 and 100. Unsupported effort values are rejected. The tunnel key permits only forwarding to the oMLX port. The client key is restricted to this model. Existing cloud profiles are independent.
