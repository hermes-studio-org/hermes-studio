# Installing Hermes Studio

[中文](./installation.zh-CN.md) · [README](../README.md)

Hermes Studio is a multi-session web cockpit for ACP-speaking coding agents. One npm package
(`hermes-studio`) runs a Node server that serves a built React SPA and spawns agent CLIs
(`hermes acp` / `qodercli --acp`) as child processes. The browser drives the sessions; the
reasoning stays inside the CLI subprocesses.

## Prerequisites

Two things, both required:

- **Node >= 22.5.** The store is `node:sqlite`, which landed in 22.5. Hermes Studio refuses to start
  on anything older, with a clear message.
- **An ACP agent CLI on your PATH** — `hermes acp` or `qodercli --acp`. This is the one
  prerequisite npm cannot install for you. Without one the cockpit still runs and you can still
  log in; you just have no backend to open a session on.

```bash
# check the agent side (Hermes self-checks; qoder needs a login first)
hermes acp --check
qodercli login          # else newSession fails with -32000
```

Node itself is easy to get:

```bash
nvm install 22 && nvm use 22      # or
brew install node                 # or https://nodejs.org/en/download
```

### Which Hermes to run

Plain Hermes is enough to drive sessions. The capabilities this cockpit itself leans on are **not**
in the released build — a per-session **thinking depth** (ACP `reasoning_effort`), a **permission
mode that survives a restart** and `session/load`, a free-form **context budget** (with
256K/512K/768K/1M presets), the **status channel** that carries memory-recall / save hints into the
cockpit's message stream, **per-process skill roots** (`HERMES_EXTERNAL_SKILLS_DIRS`, which is how a
slot sees the cockpit's own skill without anything being written into your `~/.hermes`),
**background-job completion wake-ups** (a finished `terminal(background=true)` job is relayed back as
a turn of its own, so the agent resumes instead of the turn simply ending), and each row of the running
snapshot now says whether that process is the kind that wakes the session (`notifyOnComplete`) — which
is how the cockpit shows only the ones that mean 「not finished yet」 instead of a wall of noise, **project skills the agent
can see, trust and edit** (the cockpit reports which project skills a repo has and which tier you
trust, and writes the trust level back to config — it rides the same status channel; a released
Hermes silently skips untrusted project skills without saying so), and a
**DeepSeek web backend** (`search` + `extract` on top of `DEEPSEEK_API_KEY` — DeepSeek has no separate
search key), and **surface_v1 injection** (dispatch, completion and live-call boundaries ride on the
ACP `api_content` sidecar as `_meta.hermesStudio` notes, so the operator's own words stay the only
text in a turn and rejected/completion turns leave no operator metadata in the durable transcript).
They live on the ACP branches of the fork
[`LiangYang666/hermes-agent`](https://github.com/LiangYang666/hermes-agent), and reach the cockpit
through one **tag per integration build**, in a namespace of its own:

```
studio/hermes-<upstream version>+build<N>/merge-<YYYYMMDD-HHMM>
```

A tag and not a branch, on purpose: the branch of the same name (under `yl-dev/`) is the working
ref and gets rebuilt, while a tag never moves — so pin the tag. The `studio/` prefix also keeps
ours apart from upstream's own tags (`v1.1.1`, `v1.1.1+canary.*`), while the embedded upstream
version and `+build<N>` say exactly which baseline and which fork build this is. The old
`studio/vX.Y.Z/...` format used a fork-build counter that could be mistaken for an upstream
version, so it is retired. `N` counts fork builds of that upstream baseline; a new upstream release starts again at `build1`. The timestamp in the last segment sorts, so "newest" is a `sort -V`.

**Current integration build: `studio/hermes-1.1.2+build11/merge-20270103-0042`** — the newest tag on the fork,
built on Hermes `v1.1.2`. Build 1 rebased the fork's ACP patches onto upstream v1.1.2 (65 carried commits plus
one alignment fix) and re-implemented the compaction fixes on the new `agent/compaction/` architecture; build 2
adds the ACP side of the native Hermes goal bar (#186): goal snapshots as `_meta.hermes.kind="goal"` state
frames (revision-deduplicated, `null` = cleared), the `hermes/session_control` extension forwarding only
goal/subgoal actions to the owner's `session.control` RPC, a `goal.resume` dispatch submitted as a hidden
continuation turn, `/goal` listed in the available commands, and Stop pausing an active goal. It also carries
prompt refresh as `/refresh` over ACP and gateway `slash.exec` (#181), a self-reported client label on HTTP API
steers (#169), background-task snapshots on ACP sessions, early completion frames when settlement writes are
slow, and the `hermesStudio.surfaceV1` capability declaration on the ACP initialize response. It still carries
structured `statusKind` values on status frames and logs unknown toolset names requested by a cockpit; both
replace silent prose/name guessing in older builds. Build 3 adds route-scoped reasoning defaults with
explicit sources and the Persistent eligibility/runtime projection (#190): picker ids carrying a
provider prefix now resolve to the same model capability, saved defaults match by canonical model,
provider and endpoint (unknown endpoints fail closed), and ACP exposes the inherited/default source,
per-model catalog, and Persistent availability without offering an ineligible route. Build 5 makes a session-pinned reasoning pick apply and report its
session source immediately, completes the gateway snapshot contract with the new reasoning fields,
and keeps the reasoning metadata across gateway config events. Build 6 adds the ACP side of
`clarify`: a clarification travels as an `elicitation/create` form (choices, multi-select, and
the gateway's real clarify deadline in `_meta.hermes.timeoutS`), and `/btw` is exposed over the
`_hermes/btw` extension as a read-only side question that does not write to the main transcript.
Build 7 makes permission requests carry Hermes' real approval window as `_meta.hermes.timeoutS`
(the prompt's absolute deadline converted to remaining seconds when present), so a cockpit counts
down the same window the agent enforces instead of a shorter client-side guess.
Build 8 on Hermes `v1.1.2` advertises the session's installed skills in `available_commands_update`
(metadata `_meta.hermes.kind="skill"` with origin and usage) and routes a selected skill prompt
through `command.dispatch`, including stacked `/a /b task`; ACP history replay shows `/skill task`
rather than the expanded skill body.
Build 9 on Hermes `v1.1.2` fixes native compaction reserve semantics, per-task progress/timeout wiring,
bounded transient-failure retry on a private transport pool, and attempt-level status fields carried by
`_meta.hermes.compaction` (#192); on the direct OpenAI API route, native compaction eligibility is now a
model-version floor of 5.6, admitting the gpt-6 family.
Build 10 on Hermes `v1.1.2` is the review-fix patch for build 9: the send-side admission gate keeps
the historical uncapped output-reserve behavior (so the per-turn compaction pause guard remains active
on non-native routes), SDK-wrapped connection/timeout errors are retried by the bounded native policy,
the private retry pool preserves custom-provider TLS settings, and deliberate non-commits no longer
emit a retryable compaction failure frame.
Build 11 on Hermes `v1.1.2` closes the issue #192 follow-up boundaries G1–G10: turn-start preflight
consumes the shared native decision, checkpoint feasibility prices the replayed payload, committed
history replacement resets the one-shot continuation latches, a provider-confirmed overflow keeps a
one-shot forced recovery, the deferred wait derives from compression timeouts and is clamped, status
runs bind to `turnId`, outcome/resultKind classify adoption, `wait_timeout` retains the saved message,
fallback reasons carry fixed explanations, and structured status requires ACP `initialize` capability
negotiation. It also uses the credential-pool key for `openai-api` live catalog discovery and adds
OpenAI API current-cycle spend to account usage (`kind=spend`, `source=spend_api`, CLI `--since` /
`--cycle-start-day`).
This line is for orientation only, not the source of truth: the
`TAG=$(…)` step below resolves the newest one on every run, so read it there if this sentence
never looks stale.

Build 8 adds structured provider account usage to `hermes usage --json`: Codex snapshots carry
reset credits from `rate_limit_reset_credits`, and DeepSeek reports its account balance from
`GET /user/balance`. DeepSeek declares the `explicit` fetch mode, so catalog scans never poll a
windowless balance or display a pending quota chip; the cockpit reads it on demand.

Build 9 unifies context compaction scheduling behind one policy (`agent/compaction_policy.py`):
turn start, post-tool, pre-dispatch, a final pre-send check, background summary preparation and
gateway hygiene all make the same decision. Native Responses compaction is used only when the
final outbound request enables it and the full input plus a defensible output reserve fits the
effective window with safety headroom; an unknown output budget is no longer treated as zero.
When native is unavailable, an asynchronous summary starts while there is room to continue, the
same history is never compacted twice, and synchronous recovery remains for over-budget requests,
provider rejection, model changes and forced compaction. Build 9 also decodes provider-prefixed
profile model defaults (`provider:model`) on the gateway new-session paths, sends the bare model
id on the wire, and warns when `model.default` and `model.provider` disagree.

Build 10 adds explicit native checkpoint recovery and truthful compaction visibility (#179). The
final pre-send check now runs the shared policy before the deferral guard, so a rescuable turn
takes one forced compaction (or waits for compatible in-flight work) instead of being deferred as
a soft turn, and a soft compression deferral no longer settles as a failed turn. When ordinary
inference is unsafe but a smaller checkpoint request is independently safe, the build sends one
Responses request ending in `compaction_trigger`, validates and adopts the returned checkpoint
before continuing, and drops it when the route or model changes. Overlapping background
preparations reuse compatible work and a stale result cannot overwrite a newer context. Status
frames now carry a structured `compaction` object (`id`, `phase`, `method`, `fallbackReason`,
`elapsedMs`, `adopted`, `retained`, `retryable`), so native and local compression are equally
visible in one in-session status area.

Build 11 tightens what happens after a compaction and how a waiting turn recovers (#180). Once a
native checkpoint is adopted, the next ordinary request of the turn carries the bounded
representation of the elided tool results (the original stays in the transcript behind a
recoverable marker, and an original without an archive is never elided); the same-history retry no
longer skips the fit check, so an over-budget retry ends as an explicit terminal outcome instead of
being sent. Shared preparation follows the durable store and session identity rather than one
writer handle, and a turn waiting on a compatible preparation — including the detached gateway
hygiene pass — resumes only its unsent step once when that pass lands within the deadline,
without new input. Status rows merge monotonically per operation id, so a replayed or stale frame
cannot regress a completed row, a `resumed` frame only claims adoption when adoption was already
confirmed, and non-retryable or cancelled outcomes no longer tell the operator to retry.

Build 1 on Hermes v1.1.2 retires the fork's own compaction modules in favour of fixes on the
upstream `agent/compaction/` structure (upstream refactored compaction in v1.1.2): truthful abort and
in-flight summary adoption (#165), an explicit native checkpoint entry with native priority over a
running text worker (#168/#182), one shared compaction decision point (#178), checkpoint recovery
with structured compaction status (#179), and bounded post-checkpoint tool replay, a durable
prepared-compaction claim, a final-fit veto with a real output reserve, and bounded deferred
continuation (#180). An unknown output reserve is never treated as zero, and a waiting turn resumes
its unsent step at most once within the deadline. It also exposes `/refresh` (alias
`/refresh-prompts`) over ACP and gateway `slash.exec` (#181): a refresh records an epoch for the
current session so the next turn rebuilds its system prompt while keeping history; `/refresh all`
stays messaging-only.

Build 2 on Hermes v1.1.2 projects the session's native Hermes goal over ACP (#186): the goal snapshot
travels as `_meta.hermes.kind="goal"` state frames on attach and on every owner `session.control.update`,
deduplicated by revision and cleared by `null`; the `hermes/session_control` extension forwards only
goal/subgoal actions to the owner's `session.control` RPC and submits a `goal.resume` dispatch as a hidden
continuation turn (rolling back to `goal.pause` if that launch fails); `/goal` is listed in the available
commands; and ACP cancel pauses an active goal, with interrupts carrying `hold_queue=False` so a paused goal
is not auto-resumed by the queue.

This build reports each session's tool inventory (names, descriptions, input schemas and MCP
server provenance) to the cockpit over ACP at session attach — the gateway's `tools.schema` RPC
backs the usage preview's schema detail. This capability requires the gateway to load this build;
a running gateway keeps using the fork modules it imported at startup until it is restarted.

This build also honours the silence contract on Studio completion wakes: a machine turn on the
`studio-completion` surface that has nothing to say returns `[SILENT]` and is not shown as a chat
bubble — the marker is never streamed to the page, and a trailing marker is stripped from real
replies, while the operator's own turns are untouched. The completion note now states the contract
explicitly so the model does not send an acknowledgement just to confirm receipt.

This build also carries automatic settlement of lost turns: a `unknown` turn left by a restart
no longer wedges the FIFO for CLI and panel deliveries — it is reported as interrupted and the
session moves on. Cron, automation, webhook and kanban behaviour is unchanged.

On Hermes 0.23 a session's agent lives in that home's **gateway**, and the ACP process is a
viewer attached to it — so killing a viewer no longer ends the turn, and a cockpit that assumed
the two were one process would either strand sessions or report them dead while they keep
working. This build carries that lifecycle, and still runs unchanged on a 0.22 backend
(the ACP host tells us which world it is by whether a frame carries `_meta.hermes`).

It also accepts the renamed Hermes Studio cockpit keys (`_meta.hermesStudio`,
`HERMES_STUDIO_SESSION_ROLE`) alongside the legacy Agentus names, so one fork build serves
both cockpit generations during and after the rename.

Install Hermes normally first — its installer brings the Python/Node runtime and puts `hermes` on
your PATH — then run that build on top of that runtime:

```bash
# 1. Hermes itself: the runtime the slots will use
curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash

# 2. the newest integration build, as a tag (`refs/tags/` spelled out: never ambiguous)
TAG=$(git ls-remote --tags --refs https://github.com/LiangYang666/hermes-agent.git \
      'refs/tags/studio/hermes-*' | awk '{print $2}' | sed 's#refs/tags/##' | sort -V | tail -1)
git clone --depth=1 --branch "$TAG" https://github.com/LiangYang666/hermes-agent.git ~/Project/hermes-agent

# 3. wrap it, and point the cockpit at the wrapper
mkdir -p ~/.local/bin
cat > ~/.local/bin/hermes-acp-src <<'WRAP'
#!/bin/sh
exec env PYTHONPATH="$HOME/Project/hermes-agent" hermes "$@"
WRAP
chmod +x ~/.local/bin/hermes-acp-src
HERMES_STUDIO_HERMES_CMD=~/.local/bin/hermes-acp-src npm start
```

`PYTHONPATH` puts the checkout **ahead of** the installed package, while the installed runtime still
supplies the interpreter and its dependencies — which is why step 1 is not optional. Verify what a
slot will actually run (the same check Hermes Studio suggests when a backend is missing):

```bash
PYTHONPATH=~/Project/hermes-agent hermes acp --check     # → Hermes ACP check OK
```

For a service install, put `HERMES_STUDIO_HERMES_CMD` in the environment you hand the server — see
"Running it as a service". Leaving it at the default (`hermes`) keeps a plain install working, so
the fork is an upgrade, never a requirement.

Moving to a newer build is a fetch + checkout in that same tree — `git fetch --depth=1 origin tag
<tag> && git checkout <tag>` — not a reinstall; a running slot picks it up the next time it
restarts. When the new tag moves to a newer upstream baseline (for example Hermes `v1.0.3` →
`v1.1.2`), update the installed Hermes runtime first (`hermes update`, or re-run the installer) so
the Python dependencies match the new baseline before switching the fork checkout.

### Coming from a build that ran on Hermes 0.22 or older

0.23 moved the agent into the home's gateway, so a home that already ran an older build needs two
steps beyond checking out the new tag. Both are idempotent and neither touches your transcripts:

```bash
hermes gateway install --force     # the service definition must describe THIS build
hermes sessions adopt              # binds the home's pre-gateway chats to the gateway
```

The first one matters because the installed service file is a snapshot of the build that wrote it:
a definition left over from the old shape starts a gateway that cannot verify the home's session
identity, and every slot then fails with an identity error instead of resuming. The second one
matters because ownership of a home's sessions changes with the build: without it the chats that
predate the gateway exist in the database but belong to nobody, so the cockpit's catalog leaves
them out. On a large or heavily compacted history, `sessions adopt` is also the step to rerun if a
specific old chat still refuses to open.

Finish with the same check as a fresh install — `PYTHONPATH=~/Project/hermes-agent hermes acp
--check` — and then restart the cockpit so its slots spawn against the new build.

#### Optional, and separate from the two steps above: the search index

0.23 also changed the layout of `state.db`'s full-text index. `hermes sessions optimize-storage`
rebuilds it in place — external-content, no per-message copy, no tool output — and then VACUUMs, so
a long-lived home can get a large part of that file back. It rewrites no transcripts, it is
interruptible and resumable, and **nothing about the cockpit needs it**: sessions start and resume
either way. Run it when the file is big and the box is idle:

```bash
cp ~/.hermes/state.db ~/.hermes/state.db.bak-$(date +%Y%m%d-%H%M)   # it does not back up for you
hermes gateway stop            # 0.23's gateway holds state.db; the command refuses otherwise
hermes sessions optimize-storage
hermes gateway start
```

`hermes doctor` says when it is worth doing (the notice defaults to advising, never running).

### Coming from the 0.23 integration build

Check the new tag out in the same tree, then run the same two commands — the service definition is
still a snapshot of the build that wrote it, and a home's session ownership still travels with the
build:

```bash
hermes gateway install --force     # the definition must describe THIS build
hermes sessions adopt              # idempotent; reports what it did not take over
```

Storage needs nothing: this build already sits on `state.db` schema 35 and config
`_config_version` 57, and carries no migration step.

One cosmetic trap: `hermes gateway status` may report `Service definition is stale`. That is a side
effect of a hand-edited launchd plist rather than a real mismatch, and the `gateway start` it
suggests does not fix it. Leave the running gateway alone.

## Install

### One command — the published package (public)

```bash
npx hermes-studio                # run once, nothing installed globally
npm i -g hermes-studio           # …or install it, then run `hermes-studio`
```

`npx hermes-studio` runs the cockpit in the foreground — Ctrl-C stops it, and it takes its agent
children with it.

### One command — the installer script

The same install from the repository's own script, with the checks and the fallbacks spelled out
(no `sudo`, ever):

```bash
curl -fsSL https://raw.githubusercontent.com/hermes-studio-org/hermes-studio/main/scripts/install.sh | bash
```

The installer (`scripts/install.sh`) checks Node, installs the published `hermes-studio` package with
npm (globally), and falls back to a per-user prefix (`~/.local`) if the global tree is not
writable — it never reaches for `sudo`. It prints the start command and the URL when it is done.
It refuses to run as root unless you set `HERMES_STUDIO_ALLOW_ROOT=1`.

Overrides, passed as environment variables:

| var | default | meaning |
|---|---|---|
| `HERMES_STUDIO_VERSION` | `latest` | pin a package version, e.g. `0.1.0` |
| `HERMES_STUDIO_INSTALL_DIR` | unset | install into this `npm --prefix` instead of the global one |
| `HERMES_STUDIO_REGISTRY` | npm's own | registry to fetch from |
| `HERMES_STUDIO_ALLOW_ROOT` | `0` | `1` permits running as root |
| `HERMES_STUDIO_NODE_MIN` | `22.5` | override the Node floor check |

```bash
# pin a version and a prefix
HERMES_STUDIO_VERSION=0.1.0 HERMES_STUDIO_INSTALL_DIR="$HOME/.local" \
  bash scripts/install.sh
```

### From source (a checkout)

```bash
git clone https://github.com/hermes-studio-org/hermes-studio.git
cd hermes-studio
npm start                           # installs if needed, builds, serves (scripts/start.sh)
npm run dev -w @hermes-studio/web         # front-end hot reload (Vite :5173, reachable over LAN)
npm run hermes-studio                     # the same CLI as `npx hermes-studio`, straight from the checkout
```

`npm start` (→ `scripts/start.sh`) checks the Node version, installs dependencies with
`NODE_ENV=development` when `node_modules` is missing, builds when the web bundle is stale, then
serves once (no watcher). `HERMES_STUDIO_PORT=9000 npm start` moves the port.

## CLI

```
hermes-studio [options]

  -p, --port <n>     port to listen on                 (HERMES_STUDIO_PORT, default 8788)
  -d, --data <dir>   where state lives (sqlite, login, settings)
                                                       (HERMES_STUDIO_DATA, default ~/.hermes-studio)
  -o, --open         open the cockpit in your browser once it is up
      --where        print the resolved paths and exit (starts nothing)
  -h, --help         this text
  -v, --version      print the version
```

`--where` is worth knowing: it prints what the server actually resolved — data dir, web bundle,
companion APK, Node version — and exits before anything starts. It is the one
answer to "where did my data go" (see below).

## First run

1. Start it: `hermes-studio` (or `npx hermes-studio`, or `npm start` from a checkout).
2. Open **http://localhost:8788** and log in. Default credentials:

   ```
   username: admin
   password: 123456      ← change it
   ```

   Change it in the app: **Settings → 账号** (the first card). It applies immediately and writes
   `<DATA_DIR>/credentials.json` (0600, scrypt hash).
3. Add a backend. The registry is seeded on first boot from the builtin rows (see
   [Backends](#backends)); check that `hermes` or `qoder` resolves, or point a row at your own
   command.
4. **+ new session** → pick a backend and a working directory → start it.

The first session you start will use the Hermes home your own agent already uses (`~/.hermes`)
unless the backend row names another one — see [HERMES_HOME](#hermes_home).

### Confirm the cockpit plugin is enabled

At boot Studio installs a small Hermes plugin (`hermes-studio-cockpit`) and asks Hermes to enable
it, so a gateway-owned session's own tool children receive its cockpit identity (#139) and its skill
roots get registered (#142). Enabling goes through `hermes plugins enable`, which a launcher-managed
Hermes can refuse. Studio retries on a backoff, but if it never lands, note which half is affected:
every documented **CLI** command keeps working (that one has a fallback), while the **skill** channel
has none and stays unavailable — `skill_view` answers "not found".

Check it any time:

```bash
curl -s http://localhost:8788/healthz | grep -o '"agentEnv":"[^"]*"'
```

`enabled` is the healthy answer. `installed-not-enabled` means the plugin files are in place but the
allow list does not carry the id; run this from a shell outside the launcher, then restart the
gateway:

```bash
HERMES_HOME=~/.hermes hermes plugins enable hermes-studio-cockpit
```

`HERMES_STUDIO_AGENT_ENV_PLUGIN=0` skips the whole step.

## Configuration reference

### Environment variables

| var | default | meaning |
|---|---|---|
| `HERMES_STUDIO_PORT` | `8788` | server port (never reads bare `PORT`) |
| `HERMES_STUDIO_DATA` | `~/.hermes-studio` | where state lives; see [Data directory](#data-directory) |
| `HERMES_STUDIO_TITLE` | `Hermes Studio` | this instance's own name — the tab title and the PWA label, so several cockpits on one machine are told apart |
| `HERMES_STUDIO_BRAND` | unset | path to a white-label `brand.json` (or drop it at `<DATA_DIR>/brand.json`); changes the display name, tagline, theme colour and icons on the next boot — [branding.md](branding.md) |
| `HERMES_STUDIO_HERMES_CMD` | `hermes` | binary to spawn for the hermes backend |
| `HERMES_STUDIO_QODER_CMD` | `~/.local/bin/qodercli` | ditto for qoder |
| `HERMES_STUDIO_HERMES_HOME` | `~/.hermes` | default `HERMES_HOME` for a row that does not name one |
| `HERMES_STUDIO_PERM_TIMEOUT_MS` | `300000` (5 min) | how long a permission prompt waits before auto-cancelling |
| `HERMES_STUDIO_HISTORY_PAGE` | `500` | transcript page size |
| `HERMES_STUDIO_TTS_BASE_URL` | unset | OpenAI-compatible base for server speech synthesis (`…/v1`); unset = browser voices only |
| `HERMES_STUDIO_TTS_API_KEY` / `HERMES_STUDIO_TTS_MODEL` / `HERMES_STUDIO_TTS_VOICE` | – / `tts-1` / `alloy` | ditto |
| `HERMES_STUDIO_STT_BASE_URL` | unset | OpenAI-compatible base for server transcription; unset = browser recognition only |
| `HERMES_STUDIO_STT_API_KEY` / `HERMES_STUDIO_STT_MODEL` / `HERMES_STUDIO_STT_LANGUAGE` | – / `whisper-1` / – | ditto |
| `DASHSCOPE_API_KEY` / `DASHSCOPE_BASE_URL` | – | 百炼 (DashScope) credentials; read from the process env **and** `~/.hermes/.env` |
| `HERMES_STUDIO_IDE_UPSTREAM` | unset | a code-server to embed as the panel's IDE tab (`http://127.0.0.1:8133`); unset = no IDE tab at all — see [Web IDE](./web-ide-integration.md) |

Auth variables:

| var | default | meaning |
|---|---|---|
| `HERMES_STUDIO_AUTH` | `on` | `off` = no login at all (local hacking only) |
| `HERMES_STUDIO_USERNAME` | `admin` | operator name |
| `HERMES_STUDIO_PASSWORD` | `123456` | operator password (plaintext in env) |
| `HERMES_STUDIO_PASSWORD_HASH` | — | `scrypt:<salt>:<hex>`; wins over `HERMES_STUDIO_PASSWORD` |
| `HERMES_STUDIO_SESSION_TTL_MS` | 604800000 (7d) | session lifetime |
| `HERMES_STUDIO_AUTH_SECRET` | `<DATA_DIR>/auth.secret` | cookie signing key (0600, auto-minted) |
| `HERMES_STUDIO_AUTH_TOKEN` | `<DATA_DIR>/auth.token` | machine token for scripts (0600, auto-minted) |
| `HERMES_STUDIO_LOGIN_MAX_FAILS` / `HERMES_STUDIO_LOGIN_LOCK_MS` | `5` / `30000` | per-IP brute-force lockout |
| `HERMES_STUDIO_BASIC_AUTH` | — | HTTP Basic in front of **everything** (`:pass` checks only the password) |

The voice/theme environment variables are a **bootstrap only**: the settings page (⚙ in the rail)
owns them afterwards and stores them under `<DATA_DIR>/settings.json` (0600). What the page says
wins; the env is what makes a fresh install work before anyone opens it.

### Data directory

`~/.hermes-studio` by default. It holds `hermes-studio.sqlite` (sessions + transcript), `credentials.json`,
`auth.token`, `auth.secret`, `settings.json`. It is created `0700` on first boot, and the
boot log prints it **and why that directory won**:

| order | rule |
|---|---|
| 1 | `HERMES_STUDIO_DATA` when it is set — every launcher and dev/QA instance pins this |
| 2 | `~/.hermes-studio` once it holds something, or when there is no repo-side data yet |
| 3 | `<repo>/packages/server/.data` — an existing checkout that predates this layout |

Rule 3 exists so an install that quietly switched directories cannot come up with an empty
session list (which reads exactly like "my sessions are gone"). To move such a checkout over,
boot it once with `HERMES_STUDIO_DATA=~/.hermes-studio`. `hermes-studio --where` prints what the server resolved
instead of making you guess.

Nothing ever writes inside `node_modules`: for an installed package, `<pkg>/packages/server/.data`
would be deleted by the next `npm i -g hermes-studio`, taking the transcript and the login with it.

### Ports

| port | speaks | for |
|---|---|---|
| `HERMES_STUDIO_PORT` (8788) | plain HTTP | LAN, loopback, `curl`, scripts — no cert warning, CI unchanged; **the only listener** |
| 5173 | Vite dev server | front-end hot reload, only during `npm run dev` |

TLS is terminated **in front of** this process (a reverse proxy, or a tunnel that does its own
`public_tls`) — see [TLS](#tls).

### Web IDE (code-server)

The workspace panel ships a file tree, a preview/editor and a terminal, but no IDE. Point
`HERMES_STUDIO_IDE_UPSTREAM` at a code-server of your own and an `ide` tab appears beside them:

```bash
HERMES_STUDIO_IDE_UPSTREAM=http://127.0.0.1:8133 hermes-studio
```

Hermes Studio does not start it, and it must bind **loopback only** with `--auth none` — the cockpit's
cookie is the single door. Setup, the three proxy rules and the six ways it goes wrong:
[Web IDE integration](./web-ide-integration.md).

### Login

The cockpit is behind a login by default. Two credentials exist:

| credential | how it travels | who uses it |
|---|---|---|
| session cookie | `HttpOnly` + `SameSite=Lax`, HMAC-SHA256 signed, 7d | the browser (`POST /api/auth/login`) |
| machine token | `Authorization: Bearer <t>` or `?token=<t>` | scripts, CI, launchers — read it from `<DATA_DIR>/auth.token` (0600) |

Sessions are stateless cookies with a server-side index at `<DATA_DIR>/sessions.json` (0600), so
revocation and "log out everywhere" are real and survive a restart. `HERMES_STUDIO_USERNAME` /
`HERMES_STUDIO_PASSWORD` / `HERMES_STUDIO_PASSWORD_HASH` are the bootstrap; once you save in the 账号 card the
file wins. Delete `credentials.json` to fall back to the environment.

### TLS

A plain TCP tunnel (SakuraFrp, `ssh -L`, most frp setups) forwards bytes — it does not terminate
TLS for you. So terminate TLS **in front of** the server: a reverse proxy (Caddy, nginx), or a
tunnel that does its own `public_tls`.

This process listens on plain HTTP only, on purpose: the LAN path then needs no certificate and
`curl`/scripts stay unchanged, and certificate lifecycle (issuing, rotation, SAN) lives in that
front layer instead of inside the app.

The session cookie still comes out `Secure` when the request arrived over TLS: the handler reads
`X-Forwarded-Proto` (`packages/server/src/auth.ts`), so any front layer that sets it — Caddy and
nginx both do by default — gets a `Secure` cookie with no configuration here.

### Backends

| id | command | notes |
|---|---|---|
| `hermes` | `hermes acp` | needs a Hermes install on PATH (`hermes acp --check`) |
| `qoder` | `qodercli --acp` | needs `qodercli login` first, else `newSession` fails `-32000` |
| `mock` | `node packages/server/mock/agent.mjs` | offline dev/QA: fake streaming, permission prompts, crash/plan/tool triggers |

Adding a backend is one row in `packages/server/src/acp/backends.ts`; the protocol layer never
changes.

## HERMES_HOME

A spawned agent CLI inherits the server's environment, so the server **always sets `HERMES_HOME`
explicitly**: the row's own home if it names one, otherwise the default — **your real `~/.hermes`**,
the same `state.db` your gateway and Studio have open. That is the intended production setting: a
session drives your actual agent, with your config, credentials, memory and session list.

An *inherited* `HERMES_HOME` is ignored, so where a session writes is always something you chose —
on the backend row, or via `HERMES_STUDIO_HERMES_HOME`. To keep one session's data separate, name a
directory in that row's HERMES_HOME; no permission is needed.

## Running it as a service

Hermes Studio runs in the foreground by default; a service unit keeps it up across logins and reboots.
Point the unit at the same `HERMES_STUDIO_DATA` you use interactively, or the cockpit will come up with
a different session list.

**macOS (launchd)** — `~/Library/LaunchAgents/org.hermes-studio.cockpit.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>          <string>org.hermes-studio.cockpit</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string><string>hermes-studio</string><string>--port</string><string>8788</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict><key>HERMES_STUDIO_DATA</key><string>/Users/YOU/.hermes-studio</string></dict>
  <key>RunAtLoad</key>      <true/>
  <key>KeepAlive</key>      <true/>
  <key>StandardOutPath</key>  <string>/tmp/agentus.out.log</string>
  <key>StandardErrorPath</key><string>/tmp/agentus.err.log</string>
</dict>
</plist>
```

```bash
launchctl load  ~/Library/LaunchAgents/org.hermes-studio.cockpit.plist
launchctl kickstart -k gui/$(id -u)/org.hermes-studio.cockpit   # restart
```

**Linux (systemd, user unit)** — `~/.config/systemd/user/agentus.service`:

```ini
[Unit]
Description=Hermes Studio cockpit
After=network.target

[Service]
ExecStart=/usr/bin/env hermes-studio --port 8788
Environment=HERMES_STUDIO_DATA=%h/.hermes-studio
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload
systemctl --user enable --now hermes-studio
journalctl --user -u hermes-studio -f
```

TODO(verify): the exact `env` resolution of `hermes-studio` inside a launchd/systemd unit depends on
where npm put the bin (a per-user prefix is not on a service's PATH by default) — use an absolute
path to the `hermes-studio` bin if the unit fails to start.

## Upgrade

```bash
npm i -g hermes-studio@latest            # or: npx hermes-studio@latest … for a one-off
```

Your state is untouched — `~/.hermes-studio` (or wherever `HERMES_STUDIO_DATA` points) is not inside the
package, so an upgrade cannot delete it. If you installed into a prefix with
`HERMES_STUDIO_INSTALL_DIR=~/.local`, upgrade with the same prefix. On startup the server adopts existing
session cookies once instead of logging every device out.

### Restart a self-hosted cockpit after upgrading

Installing a new package replaces files on disk; it does not restart a cockpit that is already running.
A release that changes the server, shared code, the start script or the root `package.json` only takes
effect after `:8788` is restarted. Skipping the restart leaves the old routes and old web bundle in
service — new CLI verbs answer `unknown command` and new UI behaviour is absent.

For a source checkout on the default port, restart with the project's own launcher and verify the
result:

1. Stop the running cockpit (or let its service manager restart it).
2. Start the upgraded build; for a checkout: `bash scripts/dev.sh promote v0.32.0`.
3. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/healthz` returns `ok: true`.
4. Confirm `curl -s --noproxy '*' http://127.0.0.1:8788/api/version` reports the new commit, then hard-refresh the browser (Cmd+Shift+R) so the new web bundle is loaded.

The restart briefly interrupts sessions that are already running; they resume automatically afterwards.
The gateway and the Hermes fork are not part of this particular release and need no restart.

## Uninstall

```bash
npm rm -g hermes-studio                  # remove the program (state stays)
rm -rf ~/.hermes-studio                  # remove state — SQLite, login, settings
```

If you installed into a per-user prefix, `npm rm -g --prefix ~/.local hermes-studio`. Uninstalling never
touches `~/.hermes` (your agents' own data) or any working directory.

## Troubleshooting

**Port already in use.** `hermes-studio --port 9000`, or find and stop the holder:
`lsof -nP -iTCP:8788 -sTCP:LISTEN`. Hermes Studio never reads bare `PORT` for exactly this reason.

**"No backend" / a session won't start.** The agent CLI is missing or not logged in. Run
`hermes acp --check`, or `qodercli login` (a `-32000` on `newSession` means qoder is not logged
in). Check the backend row's command in Settings; the boot log and a 探测 (probe) say whether the
command resolves.

**Login problems.**

- Forgot the password: delete `<DATA_DIR>/credentials.json` and restart — the bootstrap from
  `HERMES_STUDIO_USERNAME` / `HERMES_STUDIO_PASSWORD` applies again (or the defaults).
- Locked out by the brute-force limiter: **Settings → 登录失败锁定** lists the locked IPs with
  unlock / unlock all.
- Locked out entirely (can't log in to reach Settings): delete `<DATA_DIR>/sessions.json` to drop
  the session index, or restart the server — the in-memory lockout clears on boot.

**"My sessions are gone."** The server is reading a different data directory. Run `hermes-studio --where`
— it prints the data dir **and which rule chose it** (top of this page). The usual cause is an
existing checkout whose sessions live in `<repo>/packages/server/.data` while the install now
defaults to `~/.hermes-studio`. Boot once with `HERMES_STUDIO_DATA` set to the directory that actually holds
them, e.g. `HERMES_STUDIO_DATA=~/.hermes-studio hermes-studio` or `HERMES_STUDIO_DATA=<repo>/packages/server/.data hermes-studio`.

**The page loads but says "reconnecting" forever.** A tunnel is dropping WebSocket `Upgrade`
requests. The live stream rides on `/ws`; use a tunnel that passes WebSockets through (SakuraFrp
TCP+auto-HTTPS tunnels are verified working).

**Certificate warning on the LAN.** The server itself speaks plain HTTP on `:8788`, so a warning
means you are reaching a TLS-terminating front layer directly by IP — its certificate names a
domain, not an IP. Either use the plain-HTTP `:8788` port on the LAN, or reach the front layer by
the name its certificate was issued for.