# pi-antigravity-acp-provider

A [Pi](https://github.com/earendil-works/pi) provider for **Google Antigravity** backed by its official ACP server.

## Features

- Registers `antigravity-acp/*` models with dynamic Shift+Tab reasoning effort selection for advertised tiers.
- Uses ACP protocol v1 over the official TypeScript SDK (`@agentclientprotocol/sdk`).
- Supports streaming, cancellation, usage/quota reporting, persisted session restoration, and cost estimation from reference catalog rates.
- Bridges compatible Pi tools over an authenticated loopback MCP server; string-keyed `Type.Record` and local `$ref`/`$defs` (including non-recursive TypeBox `Cyclic`) are projected. A tool that still cannot be projected (tuples, `not`, conditionals, recursive references) is omitted, reported once per Pi session with a warning, and listed with its reason by `doctor`/`status`. Pi tools are loaded eagerly so the model calls them directly; results larger than 48 KiB reach the model truncated by Antigravity.
- Answers native Antigravity questions through Pi selectors and text inputs, returning the answer to the same running ACP prompt. Dismissed, blocked, or headless questions are cancelled instead of leaving the agent waiting.
- Supports persisted `default`, `auto-edit`, and `yolo` permission modes (default: `yolo`) with a single-use, fail-closed Pi permission broker for prompting modes.
- Verifies managed ACP runtime installs and updates against an Ed25519-signed catalog (`automatic`, `notify`, or `manual` update modes).
- Supports interactive browser OAuth, automatic SSH/headless OAuth relay, and `GEMINI_API_KEY` authentication.

## Install & setup

Install from npm:

```bash
pi install npm:pi-antigravity-acp-provider
pi
```

Or run from source:

```bash
git clone https://github.com/zacbemis/pi-antigravity-acp-provider.git
cd pi-antigravity-acp-provider
npm install
pi --no-extensions -e ./extensions/index.ts
```

In Pi:

1. Run `/login`, choose **Sign in with an account**, then **Google Antigravity (ACP)** (or **Enter an API key** / set `GEMINI_API_KEY`).
2. Wait for the official ACP server download and extraction if not already installed (~850 MB unpacked on Linux).
3. Complete Google sign-in in the browser.
4. Run `/antigravity-acp setup` to verify auth and refresh discovered models.
5. Run `/model` to select an `antigravity-acp` model and press **Shift+Tab** to pick an advertised reasoning effort.

### Runtime discovery & environment

- **Binary order:** `AGY_ACP_BIN` → managed `~/.local/opt/agy-acp/current/` → `~/.local/bin/agy_acp_server.par` → `PATH` → automatic download from the official ACP registry (a global `agy` command is not required).
- **Proxies:** Loopback MCP traffic bypasses proxies. `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` are preserved. On macOS with no explicit proxy env, enabled system HTTP proxies are probed to avoid unsupported SOCKS auto-selection. Set `PI_ANTIGRAVITY_ACP_PROXY` to an HTTP/HTTPS URL to override child proxy settings without modifying the parent environment.
- **Node & TLS:** Standalone Pi builds need `node`/`nodejs` on `PATH` (or `NODE` set). `SSL_CERT_FILE` is preserved, falling back to `NIX_SSL_CERT_FILE` or a system CA bundle.

### Experimental: use the installed `agy` CLI

Sign in through Google's `agy` CLI first, then start Pi with `AGY_ACP_CLI` set to the absolute path to the `agy` executable. For example, on macOS/Linux if `agy` is on your `PATH`:

```sh
AGY_ACP_CLI="$(command -v agy)" pi
```

Select an `antigravity-acp-cli` model in Pi's `/model` picker. The provider runs `agy acp` in the Pi session's working directory and uses the CLI's own credentials without touching Pi's existing `antigravity-acp` login. Use `/antigravity-acp setup` to probe the CLI. Pi tools use the same authenticated loopback HTTP MCP bridge as the standalone backend. This works on `agy` 1.5.25 even though its ACP handshake doesn't advertise HTTP MCP; no `mcp_config.json` is needed.

Use `/antigravity-acp permissions` to select `default` (ask before sensitive operations), `auto-edit` (agy's `accept-edits` mode), or `yolo` (the provider default; runs `agy acp --dangerously-skip-permissions` to auto-approve tool requests). Switching to or from `yolo` recreates the ACP session so the new process has the right launch flags.

The native backend does not support managed updates, Pi-side quota checks or account changes, or cross-restart ACP session restoration.

The verified standalone runtime remains the default. Unset `AGY_ACP_CLI` to return to it. An invalid explicit CLI path fails rather than falling back to another account or runtime.

### Intel macOS setup caveat

Google's standalone Intel macOS (`darwin-x86_64`) ACP builds (including `1.5.2`) have an upstream Hardened Runtime/libffi startup hang where `initialize` never answers ([upstream #1393](https://github.com/google-antigravity/antigravity-cli/issues/1393)). A `SyntaxWarning` on stderr is unrelated, and retrying or raising timeouts will not fix an affected binary. This provider does not strip or replace Google's code signatures.

While awaiting a fixed standalone build, use the official `agy` CLI directly, or opt into an executable wrapper script via `AGY_ACP_BIN` (bare executable path, not a shell command):

```sh
#!/bin/sh
exec /absolute/path/to/agy acp "$@"
```

Then select `/antigravity-acp permissions default` (the host CLI may reject `yolo` and use different mode IDs). This wrapper is a best-effort workaround, **not full host CLI backend support**: sign in via `agy` itself; this provider's login/logout, credential preflight, and quota commands are not authoritative for that backend. Do not pass permission-bypass flags.

### SSH and headless Google login

Over SSH, or on Linux without `DISPLAY`/`WAYLAND_DISPLAY`, `/login` automatically switches to a manual loopback relay:

1. Pi prints the Google authorization URL.
2. Open it in a local browser and finish sign-in.
3. Copy the **complete final `127.0.0.1` redirect URL** from the browser address bar (the page itself may show a connection error).
4. Paste the URL into Pi. The provider validates host, port, path, and OAuth state and relays it to the server's loopback listener (no SSH port-forward needed).

Set `PI_ANTIGRAVITY_ACP_OAUTH_MODE=manual` or `browser` to override auto-detection. Manual relay is not supported on Windows.

### Credentials & switching Google accounts

Each Pi profile stores its Google token under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/gemini/antigravity-acp/` (Pi's auth store holds only a non-secret marker). Credentials are isolated per profile and are not shared with `GEMINI_HOME`, macOS Keychain, or other Antigravity clients.

- **Switch accounts:** Close other Pi processes using the profile and run `/login antigravity-acp` (clears the profile's previous cached token and ACP bindings before sign-in).
- **Logout:** Run `/antigravity-acp logout` (or `account`) to immediately delete the profile's Google token and saved bindings, plus Pi's `/logout` to remove the auth marker or stored API key.

## Models & reasoning

- Models are discovered from the ACP server and cached in Pi's model store, so newly advertised models stay selectable at startup. Starts, print mode, subagents and `/model` reuse a catalog discovered in the last 24 hours without launching agy; a stale or missing catalog is discovered again, and a failed discovery keeps the stored one. `/antigravity-acp models` forces a new discovery, for example after switching accounts. Discovery runs on a short-lived ACP process and removes the empty conversation it creates once that process exits.
- Effort-qualified IDs are collapsed into one model entry per family; only advertised tiers are exposed via **Shift+Tab**.
- Listing a model does not guarantee account eligibility (e.g., some Gemini 4 models require AI Ultra or eligible Enterprise plans). If a model returns `Requested entity was not found`, verify access in the official Antigravity app/CLI and select another advertised model.

## Commands & configuration

Type `/antigravity-acp ` in Pi for subcommand and option tab-completion:

```text
/antigravity-acp setup
/antigravity-acp doctor [--verbose]
/antigravity-acp status
/antigravity-acp quota
/antigravity-acp models
/antigravity-acp update
/antigravity-acp updates [automatic|notify|manual]
/antigravity-acp logout | account
/antigravity-acp permissions [default|auto-edit|yolo]
/antigravity-acp tool-activity [off|compact|full]
```

Settings live in `$PI_CODING_AGENT_DIR/antigravity-acp-provider/config.json` (default `PI_CODING_AGENT_DIR`: `~/.pi/agent`):

- `permissions`: `yolo` (default), `auto_edit`, or `default`
- `runtimeUpdates`: `automatic` (default), `notify`, or `manual` — see [`docs/RUNTIME-UPDATES.md`](docs/RUNTIME-UPDATES.md)
- `toolActivity`: `compact` (default), `off`, or `full`
- `contextWindow`: `450000` tokens by default. Pi compacts above `contextWindow - reserveTokens` (433,616 tokens with Pi's default reserve), leaving headroom before agy's [reported ~500K server-side compaction](https://github.com/zacbemis/pi-antigravity-acp-provider/issues/151). Set an integer from `65537` to `1000000` to override this for both the managed and native CLI providers. Restart Pi after changing it.
- `nativeWorkflows`: `false` (default) — excludes `run_workflow` so Antigravity does not generate `skills/system/run-workflow/SKILL.md` in your workspace (see [upstream #1330](https://github.com/google-antigravity/antigravity-cli/issues/1330)). Set to `true` to let the tool lists below control its availability.
- `enabledTools`: unset by default — allow only the listed Antigravity built-in tool IDs, e.g. `["search_web", "read_url_content"]`. An empty array or a non-array value disables all built-in tools and leaves Pi MCP tools available.
- `disabledTools`: `[]` (default) — deny the listed Antigravity built-in tool IDs, e.g. `["run_command", "generate_image"]`. The denylist wins when both lists are set. `run_workflow` is added to it while `nativeWorkflows` is `false`.

Restart Pi after changing tool settings. These filters apply to new, loaded, and resumed ACP sessions. They do not filter Pi's `pi_*` MCP tools or replace permission controls, and require an ACP runtime that honors the metadata (verified on managed ACP 1.5.2).

- `sharedProcess`: `false` (default) — set to `true` to let concurrent Pi sessions, such as a parent and its subagents, share one Antigravity ACP process, with at most `maxSessionsPerProcess` sessions (default `4`) on each. A process serves only one account: sessions with different credentials never share it. Antigravity frees a session's memory only when its process exits, so a process that has set up 6 sessions takes no new ones and closes once its last session ends; an empty process closes after the binding idle window (`PI_ANTIGRAVITY_BINDING_IDLE_MS`, default 5 minutes). `PI_ANTIGRAVITY_MAX_BINDINGS` still counts session bindings, not processes. Measured on agy 1.4.3, the server costs about 272 MB once and each session adds about 140 MB, so every extra session on a shared process saves about 270 MB, and a new session on a running process is ready in about 0.7 s instead of 2.9 s. `doctor` lists each shared process with its live sessions, setups, draining state and updates dropped for an unknown session.

Saved ACP session bindings are stored beside `config.json` in `sessions.json`. Utility sessions (model discovery, quota, auth) run in `utility-cwd/` beside the config so they do not write into your workspace.

### Quota event API

Other Pi extensions can request the cached (60s) quota snapshot from the event bus:

```ts
pi.events.emit("antigravity-acp:quota:request", { reply: (result) => { /* { ok: true, quota } | { ok: false, error } */ } });
```

`AntigravityQuotaSnapshot` is exported from `extensions/index.ts`:
`{ at: number; groups: { displayName: string; buckets: { window: string; remainingFraction: number; resetTime?: string }[] }[] }`.

### Error diagnostics

A turn that fails with a provider error also carries one entry in the assistant message's `diagnostics`, so hosts and extensions can branch on fields instead of parsing `errorMessage`:

```ts
{ type: "antigravity-acp:error", timestamp, error: { name, message, code }, details? }
```

`error.code` is one of `auth`, `model`, `protocol`, `quota`, `spawn`, `timeout`, `process_exit`, `invalid_input` or `aborted`. Quota errors add `details`:

- Account quota exhausted: `{ reason: "account_exhausted", model, resetAt? }`, with `resetAt` as an ISO 8601 time.
- Persistent 429 `RESOURCE_EXHAUSTED`: `{ reason: "rate_limited", retries, nextRetryMs? }`.

## Reliability & diagnostics

- **Early lifecycle & debug logs:** Valid requests emit Pi's `start` event before setup begins. Set `PI_ANTIGRAVITY_ACP_DEBUG=1` to write private, bounded JSONL phase/timing metadata logs under `$PI_CODING_AGENT_DIR/antigravity-acp-provider/debug/` (paths are listed in `status`/`doctor`). See [`docs/DIAGNOSTICS.md`](docs/DIAGNOSTICS.md).
- **Timeouts & recovery:** Prompts use inactivity watchdogs (10 minutes idle while streaming; 60 minutes while a tool or permission request is active; configurable via `promptIdleTimeoutMs` / `promptWorkIdleTimeoutMs`). Cancellation sends `session/cancel` with a 1.5s force-close grace period. With `sharedProcess`, an unresponsive session is abandoned instead of force-closing the process, its next turn restores it on another process, and the shared process closes only if the whole server stops answering. Warm bindings default to capacity 4 and 5-minute idle expiry.
- **Rate limits & quota errors:** Account quota exhaustion and persistent HTTP 429 `RESOURCE_EXHAUSTED` retry loops (beyond 2 retries or 15s of announced retry delay) fail with a `quota` error starting with `Antigravity quota exceeded` so Pi does not auto-retry them. Antigravity logs these retries without naming the session, so with `sharedProcess` they are counted only while a single turn runs on the process; otherwise a stalled session fails through its idle watchdog instead.
- **Refused and over-long prompts:** After a quota error or Antigravity's plain-text context overflow reply (`The input token count exceeds the maximum number of tokens allowed (…)`), the ACP session and its saved record are discarded, so the next turn rebuilds from Pi history instead of appending the same request to the server-side session again. The overflow reply fails the turn as `Antigravity context overflow: …`, which Pi recognizes as a context overflow and compacts.
- **Slash commands in prompts:** Leading slashes (and `/plan`, `/usage`, `/logout`) are prefixed with an invisible `U+200B` so the ACP server passes them to the model as text rather than intercepting them.
- **System instructions:** Instructions, history, and the current request share a 180,000-byte UTF-8 prompt budget. Only history is trimmed; a prompt that cannot fit the instructions and request intact is rejected. Mid-turn instruction changes complete the active prompt and force a fresh session on the next turn.
- **Steering:** A steer queued during a Pi-handled tool call cancels the current prompt and becomes the next request in the same Antigravity session, with the tool result included as context. If the session can't be reused, the provider rebuilds it from Pi history. Tools that run entirely inside Antigravity don't create a Pi tool boundary, so queued messages during those calls wait until the ACP turn returns. To use Pi tool boundaries instead, set `enabledTools` to `[]` and restart Pi. The task must have an equivalent Pi tool exposed through MCP.

## Security boundary

This provider launches a full coding agent with your OS privileges. **The default `yolo` mode allows Antigravity-native commands and edits without confirmation.** Use `/antigravity-acp permissions default` for confirmation prompts.

- Disabling ACP filesystem/terminal client callbacks is **not a sandbox** for Antigravity-native tools.
- Pi hooks govern tools routed through the `pi_` MCP namespace; native tools are governed by Antigravity policy and ACP permission requests.
- New and restored sessions must advertise and confirm the requested mode. `auto-edit` negotiates `auto_edit` or an advertised `accept-edits` alias; unsupported modes (such as `yolo` on a host CLI exposing only `auto`/`plan`) fail closed with advertised mode names rather than silently falling back.
- Failed mode switches or unexpected mode-change notifications immediately close and invalidate the affected session.

## Compatibility

- **Node.js:** `>=22.19.0` (CI tests 22.19.0 and 24).
- **Pi & ACP:** Supports Pi 1.5.x+ (CI uses Pi 1.7.0), ACP SDK 2.12.0, and ACP protocol 1 (uses the full-v1 `/unstable` entrypoint for draft usage/lifecycle fields; does not enable experimental ACP v2).
- **Platforms:** Linux x64/ARM64 (glibc only; Alpine/musl is rejected), macOS ARM64/Intel (see [Intel macOS caveat](#intel-macos-setup-caveat)), and Windows x64/ARM64. Bundled signed catalog approves Antigravity ACP releases through `1.5.2`.

## Development

```bash
npm run check           # typecheck + unit tests
npm run test:packed     # isolated npm pack + install smoke test
npm run test:real-acp   # initialize installed Antigravity ACP server (opt-in)
npm run test:live       # real authenticated prompt (opt-in)
npm run test:qualify    # live cancel, restore, MCP, model, permission checks (opt-in)
npm audit --audit-level=moderate
```

See [`docs/MAINTENANCE.md`](docs/MAINTENANCE.md) for release, CI, and runtime-catalog signing workflows.

## License

MIT
