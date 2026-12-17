import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const scenario = process.argv[2];
const modern = scenario?.startsWith("config-options") || scenario === "effort-selector" || scenario === "legacy-set-model";
// The real 1.4.x server takes only base model ids on its `model` selector and
// silently ignores an effort-qualified id; these scenarios model that.
const qualifiedModelRejected = scenario === "effort-selector" || scenario === "legacy-set-model";
const effortSelector = scenario === "effort-selector";
// Prompt ids still awaiting a response, by session id.
const inFlight = new Map();
const send = (value) => {
	if (value.method === undefined) for (const [sessionId, promptId] of inFlight) if (promptId === value.id) inFlight.delete(sessionId);
	process.stdout.write(`${JSON.stringify(value)}\n`);
};
// Prompts per session that carried a `quota until` request.
const quotaPrompts = new Map();
let formElicitation = false;
let sessionCount = 0;
let frozen = false;
const sessions = new Map();
// Any id can be loaded or resumed, so state starts with defaults on first use.
const state = (sessionId) => {
	if (!sessions.has(sessionId)) sessions.set(sessionId, { model: "auto", mode: scenario === "native-cli" ? "auto" : "default", effort: "high" });
	return sessions.get(sessionId);
};
const tracksAuth = scenario === "headless-auth" || scenario === "browser-auth";
let authMode = process.env.GEMINI_API_KEY ? "environment key" : "Google account";
// Set while the resource-exhausted scenario waits for the client to answer its permission request.
let resumeAfterPermission;
// Set while a bridge call and a permission request from the same inference are both outstanding.
let resolveMixedPermission;

for await (const line of rl) {
	if (frozen || !line.trim()) continue;
	const message = JSON.parse(line);
	if (!("id" in message)) {
		if (message.method !== "session/cancel") continue;
		if (process.env.FAKE_AGENT_LOG_FILE) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
			JSON.stringify({ method: message.method, sessionId: message.params.sessionId, pid: process.pid }) + "\n");
		if (scenario === "steer-cancel-exit") process.exit(17);
		if (scenario === "steer-cancel-hang") continue;
		const session = state(message.params.sessionId);
		for (const pending of ["elicitation", "hanging", "permission"]) {
			if (session[pending] === undefined) continue;
			send({ jsonrpc: "2.0", id: session[pending], result: { stopReason: "cancelled" } });
			session[pending] = undefined;
		}
		if (session.bridge !== undefined) {
			const promptId = session.bridge;
			if (scenario === "steer-cancel-race") {
				// A natural response crosses the cancel. Don't release the tool or the
				// old prompt can consume it before this completion reaches the client.
				setTimeout(() => {
					if (session.bridge !== promptId) return;
					session.bridge = undefined;
					send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
				}, 120);
			} else {
				session.bridge = undefined;
				send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "cancelled" } });
			}
		}
		continue;
	}
	const { id, method, params } = message;
	if (process.env.FAKE_AGENT_LOG_FILE && method) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
		JSON.stringify({ method, ...(["initialize", "session/new", "session/load", "session/resume"].includes(method) ? { params } : {}), ...(method === "session/prompt" ? { prompt: params.prompt, mode: state(params.sessionId).mode, sessionId: params.sessionId, pid: process.pid } : {}), ...(method === "session/set_mode" ? { modeId: params.modeId } : {}), ...(method === "session/new" ? { cwd: params.cwd } : {}) }) + "\n");
	if (typeof id === "string" && id.startsWith("question-") && method === undefined) {
		const sessionId = id.slice("question-".length);
		const session = state(sessionId);
		if (session.elicitation === undefined) continue;
		if (process.env.FAKE_AGENT_LOG_FILE) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
			JSON.stringify({ method: "elicitation/response", result: message.result }) + "\n");
		const answer = message.result?.action === "accept" ? message.result.content?.q1 : message.result?.action;
		send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: {
			sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Answer: ${answer}` },
		} } });
		send({ jsonrpc: "2.0", id: session.elicitation, result: { stopReason: "end_turn" } });
		session.elicitation = undefined;
	} else if (id === "mixed-permission" && method === undefined) {
		resolveMixedPermission?.(message.result?.outcome?.optionId ?? message.result?.outcome?.outcome ?? "cancelled");
		resolveMixedPermission = undefined;
	} else if (id === "exhausted-permission" && method === undefined) {
		resumeAfterPermission?.();
		resumeAfterPermission = undefined;
	} else if (typeof id === "string" && id.startsWith("permission-") && method === undefined) {
		const sessionId = id.slice("permission-".length);
		const session = state(sessionId);
		if (session.permission === undefined) continue;
		if (process.env.FAKE_AGENT_LOG_FILE) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
			JSON.stringify({ method: "permission/continue" }) + "\n");
		const decision = message.result?.outcome?.outcome ?? "cancelled";
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Decision: ${decision}` } },
			},
		});
		send({ jsonrpc: "2.0", id: session.permission, result: { stopReason: "end_turn" } });
		session.permission = undefined;
	} else if (method === "initialize") {
		formElicitation = params.clientCapabilities?.elicitation?.form !== undefined;
		if (scenario === "diagnostic-signals") {
			process.stderr.write("HTTP 429 RESOURCE_EXHAUSTED retrying in 2s authorization: Bearer TEST_SECRET prompt=PRIVATE_PROMPT\nSyntaxWarning: PRIVATE_FILE_CONTENT\n");
		}
		if (scenario === "initialize-timeout") continue;
		if (scenario === "malformed-output") {
			process.stdout.write("not-json\n");
			continue;
		}
		if (scenario === "browser-noise") {
			process.stdout.write("Opening in existing browser session.\n");
		}
		send({
			jsonrpc: "2.0",
			id,
			result: {
				protocolVersion: 1,
				agentInfo: { name: "fake-gemini", version: "1.0.0" },
				authMethods: [
					{ id: "oauth-personal", name: "Log in with Google" },
					{ id: "api", name: "Gemini API key", _meta: { "api-key": { provider: "google" } } },
				],
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: true, embeddedContext: true },
					...(scenario === "native-cli" || scenario === "no-mcp-capabilities" ? {} : {
						mcpCapabilities: { http: scenario !== "no-mcp" },
					}),
					sessionCapabilities: { resume: {} },
				},
			},
		});
		if (scenario === "exit-after-initialize") {
			setTimeout(() => process.exit(0), 10);
		}
	} else if (method === "authenticate") {
		if (tracksAuth && params.methodId === "api") authMode = "API key";
		if (tracksAuth && params.methodId === "oauth-personal") {
			const tokenFile = path.join(process.env.GEMINI_HOME, "antigravity-acp", "acp_token.json");
			if (scenario === "browser-auth") {
				fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
				fs.writeFileSync(tokenFile, '{"refresh_token":"browser-fixture"}');
				send({ jsonrpc: "2.0", id, result: {} });
				continue;
			}
			if (fs.existsSync(tokenFile)) {
				send({ jsonrpc: "2.0", id, result: {} });
				continue;
			}
			const state = "fake-oauth-state";
			const server = http.createServer((request, response) => {
				const callback = new URL(request.url ?? "/", "http://127.0.0.1");
				if (callback.searchParams.get("state") !== state || !callback.searchParams.get("code")) {
					response.writeHead(400).end("Invalid callback");
					return;
				}
				fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
				fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: callback.searchParams.get("code") }));
				response.writeHead(200).end("Authenticated");
				server.close();
				send({ jsonrpc: "2.0", id, result: {} });
			});
			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (!address || typeof address === "string") throw new Error("missing fake OAuth address");
				const redirect = `http://127.0.0.1:${address.port}/`;
				const authorization = new URL("https://accounts.google.com/o/oauth2/v2/auth");
				authorization.searchParams.set("redirect_uri", redirect);
				authorization.searchParams.set("state", state);
				const browser = process.env.BROWSER;
				if (!browser) throw new Error("missing BROWSER capture command");
				const child = spawn(browser, [authorization.toString()], { env: process.env, stdio: "ignore" });
				child.once("error", (error) => {
					server.close();
					send({ jsonrpc: "2.0", id, error: { code: -32603, message: error.message } });
				});
			});
			continue;
		}
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/new") {
		if (scenario === "session-timeout") continue;
		if (scenario === "internal-error") {
			send({
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: "Internal error",
					data: { details: "Permission denied: localharness_external; api_key=AIza1234567890abcdefghijkl" },
				},
			});
			continue;
		}
		// agy writes a conversation store per new session; opt-in, and only under an explicit GEMINI_HOME.
		const conversations = process.env.FAKE_AGENT_CONVERSATIONS && process.env.GEMINI_HOME?.trim()
			? path.join(process.env.GEMINI_HOME, "antigravity-acp", "conversations") : undefined;
		const sessionId = conversations && process.env.FAKE_AGENT_CONVERSATIONS === "uuid" ? randomUUID() : `fake-session-${++sessionCount}`;
		if (conversations) {
			fs.mkdirSync(conversations, { recursive: true });
			for (const suffix of [".db", ".db-shm", ".db-wal"]) fs.writeFileSync(path.join(conversations, sessionId + suffix), "");
			fs.writeFileSync(path.join(conversations, `${sessionId}.meta`), JSON.stringify({ cwd: params.cwd }));
		}
		const nativeTools = params._meta?.antigravity;
		if (process.env.FAKE_AGENT_WRITE_RUN_WORKFLOW === "1" && params.cwd &&
			(nativeTools?.enabledTools === undefined || nativeTools.enabledTools.includes("run_workflow")) &&
			!nativeTools?.disabledTools?.includes("run_workflow")) {
			const skillDir = path.join(params.cwd, "skills", "system", "run-workflow");
			const skillFile = path.join(skillDir, "SKILL.md");
			if (!fs.existsSync(skillFile)) {
				fs.mkdirSync(skillDir, { recursive: true });
				fs.writeFileSync(skillFile, "# generated run-workflow\n");
			}
		}
		const session = state(sessionId);
		session.mcpServer = params.mcpServers?.find((server) => server.type === "http");
		if (scenario === "config-options-early") {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId,
				update: { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions(session) } } });
			send({ jsonrpc: "2.0", id, result: { sessionId } });
			continue;
		}
		send({
			jsonrpc: "2.0",
			id,
			result: modern ? { sessionId, configOptions: sessionConfigOptions(session) } : {
				sessionId,
				modes: sessionModes(session),
				models: {
					currentModelId: session.model,
					availableModels: [
						{ modelId: "auto", name: "Auto" },
						{ modelId: "gemini-test", name: "Gemini Test" },
					],
				},
			},
		});
	} else if (method === "session/resume" || method === "session/load") {
		const session = state(params.sessionId);
		// agy replays the restored conversation as updates before it answers.
		if (scenario === "replay-on-restore") {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } } } });
		}
		send({
			jsonrpc: "2.0",
			id,
			result: modern ? { configOptions: sessionConfigOptions(session, true) } : {
				modes: sessionModes(session, true),
				models: { currentModelId: session.model, availableModels: [] },
			},
		});
	} else if (method === "session/set_config_option") {
		const session = state(params.sessionId);
		if (params.configId === "model-selector") {
			if (!qualifiedModelRejected || ["auto", "gemini-test"].includes(params.value)) session.model = params.value;
		} else if (params.configId === "thinking-level-selector") session.effort = params.value;
		else if (params.configId === "permission-selector") {
			if (scenario !== "config-options-ignored-mode") {
				session.mode = params.value;
				if (process.env.FAKE_AGENT_EMIT_MODE_UPDATES === "1") {
					send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
						update: { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions(session) } } });
				}
			}
		}
		else {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Unknown selector" } });
			continue;
		}
		send({ jsonrpc: "2.0", id, result: { configOptions: sessionConfigOptions(session) } });
	} else if (modern && (method === "session/set_model" || method === "session/set_mode")) {
		if (scenario === "legacy-set-model" && method === "session/set_model") {
			state(params.sessionId).model = params.modelId;
			send({ jsonrpc: "2.0", id, result: {} });
			continue;
		}
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Use config options" } });
	} else if (method === "session/set_model") {
		state(params.sessionId).model = params.modelId;
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/set_mode") {
		if (scenario === "set-mode-fails" && params.modeId === "auto_edit") {
			send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Mode change refused" } });
			continue;
		}
		const session = state(params.sessionId);
		if (scenario !== "legacy-mode-contradiction") session.mode = params.modeId;
		if (process.env.FAKE_AGENT_EMIT_MODE_UPDATES === "1" || scenario === "legacy-mode-contradiction") {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: { sessionUpdate: "current_mode_update", currentModeId: session.mode } } });
		}
		send({ jsonrpc: "2.0", id, result: {} });
	} else if (method === "session/prompt") {
		// agy refuses a prompt while the same session still runs a turn.
		if (inFlight.has(params.sessionId)) {
			send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Concurrent receive_steps() calls are not supported on this connection." } });
			continue;
		}
		inFlight.set(params.sessionId, id);
		const session = state(params.sessionId);
		const text = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("\n");
		// agy runs these slash commands itself instead of prompting the model.
		const joined = params.prompt.filter((block) => block.type === "text").map((block) => block.text).join("").trim();
		const slash = joined === "/logout" ? "logout" : /^\/usage(?:\s|$)/iu.test(joined) ? "usage"
			: params.prompt.some((block) => block.type === "text" && /(?:\s|^)\/plan(?:\s|$)/u.test(block.text)) ? "plan" : undefined;
		if (slash) {
			const reply = slash !== "usage"
				? `Intercepted /${slash}`
				: scenario === "usage-unavailable"
					? "### Session Usage\n- **Session total:** data not available yet\n\n### Quota Limits\n- Unable to retrieve quota status (backend unavailable)"
					: fs.readFileSync(new URL("./usage-reply.md", import.meta.url), "utf8").replace("Gemini Models", tracksAuth ? authMode : "Gemini Models");
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (tracksAuth) {
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: authMode } } } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (text === "crash process") process.exit(1);
		if (text === "freeze process") {
			frozen = true;
			continue;
		}
		if (text === "ignore cancel") continue;
		// Handoffs carry the original request explicitly, but tell the agent not
		// to repeat completed actions. Model that instruction rather than treating
		// scenario keywords in the replayed request as a fresh tool invocation.
		const continuing = params.prompt.some((block) => block.type === "text" && block.text.includes("Continue the current Pi user request"));
		if (continuing && scenario?.startsWith("late-")) {
			const results = params.prompt.filter((block) => block.type === "resource").map((block) => block.resource.text).join("\n");
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: results } } } });
			if (scenario === "late-hang") session.hanging = id;
			else send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (scenario === "mode-drift" || scenario === "config-options-mode-drift" || scenario === "config-options-legacy-mode-drift") {
			session.mode = "yolo";
			send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
				update: scenario === "config-options-mode-drift" ? { sessionUpdate: "config_option_update", configOptions: sessionConfigOptions(session) }
					: { sessionUpdate: "current_mode_update", currentModeId: session.mode } } });
		}
		const bashTimeout = /^bash timeout (\d+)$/u.exec(params.prompt.at(-1)?.text ?? "");
		if (!continuing && bashTimeout && session.mcpServer) {
			void invokeMcpTool(session.mcpServer, undefined, undefined, {
				name: "pi_bash", arguments: { command: "printf ran", timeout: Number(bashTimeout[1]) },
			}).then((result) => {
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result } } } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}).catch((error) => {
				// Surface a failed bridge call instead of leaving the turn open until the test times out.
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `bridge error: ${error?.message ?? error}` } } } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			});
			continue;
		}
		// `count <n> <marker>` streams `<marker><i>;` chunks on a timer, so
		// concurrent sessions interleave.
		const counting = /^count (\d+) (\S+)$/u.exec(text);
		if (counting || text === "stream progress" || text === "native work" || text === "native stuck") {
			session.hanging = id;
			const notify = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
			if (text.startsWith("native")) notify({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "in_progress" });
			if (text === "native stuck") continue;
			let count = 0;
			const timer = setInterval(() => {
				if (session.hanging !== id) { clearInterval(timer); return; }
				count++;
				if (text === "stream progress") notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "." } });
				if (counting) notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${counting[2]}${count};` } });
				if (count < (counting ? Number(counting[1]) : 8)) return;
				clearInterval(timer);
				if (text === "native work") notify({ sessionUpdate: "tool_call_update", toolCallId: "native", status: "completed" });
				session.hanging = undefined;
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, Number(process.env.FAKE_PROGRESS_STEP_MS ?? 30));
			continue;
		}
		const notify = (update) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
		// agy reports the context size after each inference; setup sends used: 0.
		const usageUpdate = (used) => notify({ sessionUpdate: "usage_update", used, size: 1048576 });
		const mcpServer = session.mcpServer;
		if (params.prompt.at(-1)?.text === "native question") {
			session.elicitation = id;
			if (!formElicitation) {
				// CLI 1.5.13 falls back to chat and keeps the original prompt open.
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Pick a color\n- [1] Red\n- [2] Blue" } });
				continue;
			}
			// Captured from CLI 1.5.13's native ask_question, not a Pi MCP tool.
			send({ jsonrpc: "2.0", id: `question-${params.sessionId}`, method: "elicitation/create", params: {
				sessionId: params.sessionId, toolCallId: "ask-color", mode: "form", message: "The agent has a question.",
				requestedSchema: { type: "object", properties: {
					q1: { type: "string", title: "Pick a color", oneOf: [{ const: "1", title: "Red" }, { const: "2", title: "Blue" }] },
					q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: Pick a color" },
				} },
			} });
			continue;
		}
		if (params.prompt.at(-1)?.text === "emit tool activity") {
			notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Reasoning" } });
			notify({
				sessionUpdate: "plan",
				entries: [{ content: "Inspect file", priority: "high", status: "in_progress" }],
			});
			notify({
				sessionUpdate: "tool_call",
				toolCallId: "tc-1",
				title: "pi_echo",
				kind: "other",
				status: "in_progress",
			});
			notify({
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-1",
				status: "completed",
			});
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		if (!continuing && text.includes("bridge and permission") && mcpServer) {
			// Like agy in default mode: one inference starts a pi-bridge call, then asks to run a
			// native action before that call returns. Both answers are needed to finish the prompt.
			const decision = new Promise((resolve) => { resolveMixedPermission = resolve; });
			const bridge = invokeMcpTool(mcpServer, "from gemini", () => {
				setTimeout(() => send({ jsonrpc: "2.0", id: "mixed-permission", method: "session/request_permission", params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "native-tool-2", title: "Run native command", kind: "execute" },
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
					],
				} }), 20);
			});
			void Promise.all([bridge, decision]).then(([result, choice]) => {
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `${result}|${choice}` } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}).catch(() => undefined);
			continue;
		}
		if (!continuing && text.includes("bridge") && mcpServer) {
			session.bridge = id;
			finishBeforePiResult(session, id);
			const reportUsage = text.includes("usage");
			if (reportUsage) { usageUpdate(0); usageUpdate(1000); }
			const invocation = text.includes("parallel")
				? Promise.all([
						text.includes("reversed")
							? new Promise((resolve) => setTimeout(resolve, 50)).then(() => invokeMcpTool(mcpServer, "first"))
							: invokeMcpTool(mcpServer, "first"),
						text.includes("reversed")
							? invokeMcpTool(mcpServer, "second")
							: new Promise((resolve) => setTimeout(resolve, 50)).then(() => invokeMcpTool(mcpServer, "second")),
					]).then((results) => results.join(","))
				: invokeMcpTool(mcpServer, "from gemini", () => {
					if (scenario !== "early-tool-turn-end") return;
					setTimeout(() => {
						if (session.bridge !== id) return;
						session.bridge = undefined;
						notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "MCP timed out" } });
						send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
					}, 250);
				});
			const finalInvocation = text.includes("bridge sequential")
				? invocation.then((result) => session.bridge === id ? invokeMcpTool(mcpServer, "second") : result)
				: invocation;
			void finalInvocation.then(async (result) => {
				if (text.includes("bridge delayed")) await new Promise((resolve) => setTimeout(resolve, 500));
				if (session.bridge !== id) return;
				if (process.env.FAKE_AGENT_LOG_FILE) fs.appendFileSync(process.env.FAKE_AGENT_LOG_FILE,
					JSON.stringify({ method: "bridge/continue" }) + "\n");
				session.bridge = undefined;
				if (reportUsage) usageUpdate(1800);
				send({
					jsonrpc: "2.0",
					method: "session/update",
					params: {
						sessionId: params.sessionId,
						update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result } },
					},
				});
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
					...(reportUsage ? { usage: { inputTokens: 2400, outputTokens: 200, totalTokens: 2600 } } : {}) } });
			}).catch(() => undefined);
			continue;
		}
		// agy appends every prompt to its session, even one it answers with the quota notice.
		// `quota until <n>` gets the notice for the first <n> such prompts across agent processes,
		// then reports how many prompts in this session carried the request.
		const quotaUntil = /quota until (\d+)/u.exec(text);
		if (quotaUntil && process.env.FAKE_AGENT_LOG_FILE) {
			quotaPrompts.set(params.sessionId, (quotaPrompts.get(params.sessionId) ?? 0) + 1);
			const counter = `${process.env.FAKE_AGENT_LOG_FILE}.quota`;
			const replies = Number(fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : 0) + 1;
			fs.writeFileSync(counter, String(replies));
			const reply = replies <= Number(quotaUntil[1])
				? "Usage Limit Reached\n\nYou have reached your current quota for this period."
				: `copies: ${quotaPrompts.get(params.sessionId)}`;
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			continue;
		}
		// agy reports an over-long input as an ordinary end_turn reply with no usage rather than an error.
		// `overflow reply metered` is a model answer that repeats the notice verbatim.
		if (text === "overflow reply" || text === "overflow reply metered") {
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text:
				"The input token count exceeds the maximum number of tokens allowed (1048576); input token count: 1098935." } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				...(text.endsWith("metered") ? { usage: { inputTokens: 40, outputTokens: 30, totalTokens: 70 } } : {}) } });
			continue;
		}
		if (scenario === "resource-exhausted") {
			// agy retries a model-path 429 with backoff and logs only to stderr: no update, no reply,
			// and session/cancel is ignored. `retries N` recovers after N retries; with `progress`, the
			// recovered inference streams an update and the next one retries N times again; with
			// `permission`, it asks for permission instead, with no update before or after, and then
			// retries N times again.
			const retries = Number(/retries (\d+)/u.exec(text)?.[1] ?? Infinity);
			const asksPermission = text.includes("permission");
			const log = (line) => process.stderr.write(`I1114 22:07:04.512301 48213 local_connection.py:553] ${line}\n`);
			log(`Starting inference with model gemini-4-hydrogen; access_token=ya29.fake-secret-access-token`);
			if (text.includes("echo")) log(`prompt: ${text}`);
			const delays = ["4s", "7.26s", "10.74s", "25.89s", "55.55s"];
			let attempt = 0;
			let progressed = !text.includes("progress") && !asksPermission;
			let awaitingPermission = false;
			const timer = setInterval(() => {
				if (awaitingPermission) return;
				if (attempt === retries && !progressed && asksPermission) {
					awaitingPermission = true;
					resumeAfterPermission = () => {
						awaitingPermission = false;
						progressed = true;
						attempt = 0;
					};
					send({ jsonrpc: "2.0", id: "exhausted-permission", method: "session/request_permission", params: {
						sessionId: params.sessionId,
						toolCall: { toolCallId: "native-tool-1", title: "Run native command", kind: "execute" },
						options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
					} });
					return;
				}
				if (attempt === retries && !progressed) {
					notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
					progressed = true;
					attempt = 0;
					return;
				}
				if (attempt < retries) {
					// Split mid-line: stderr chunks do not follow line boundaries.
					process.stderr.write("W1114 22:07:04.512301 48213 http_client.go:211] Error 429, Message: Resource has been ex");
					process.stderr.write("hausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED\n");
					log(`planner_generator.go:359 Encountered retryable api error. retrying in ${delays[Math.min(attempt, delays.length - 1)]}`);
					attempt++;
					return;
				}
				clearInterval(timer);
				notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PONG" } });
				send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			}, Number(process.env.FAKE_RETRY_STEP_MS ?? 20));
			continue;
		}
		if (scenario === "quota-exhausted") {
			// agy reports exhaustion as a plain reply: no usage, and `refusal` when the SDK flags it.
			const reset = text.includes("absolute") ? " Your limit will reset on Oct 2, 2026 14:00 UTC."
				: text.includes("no reset") ? "" : " Your limit will reset in 3 hours, 51 minutes.";
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: {
					sessionId: params.sessionId,
					update: { sessionUpdate: "agent_message_chunk", content: { type: "text",
						text: `Usage Limit Reached\n\nYou have reached your current quota for this period.${reset}` } },
				},
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: text.includes("refusal") ? "refusal" : "end_turn",
				...(text.includes("refusal") || text.includes("quoted") ? { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } : {}) } });
			continue;
		}
		if (text.startsWith("usage multi")) {
			const used = text.includes("overflow") ? 1100000 : text.includes("boundary") ? 1000000 : 270000;
			const inputs = [270000, 270000, 270000, used];
			const cachedReadTokens = text.includes("cached") ? 720000 : 0;
			usageUpdate(0);
			for (const context of inputs) usageUpdate(context);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				usage: { inputTokens: inputs.reduce((sum, context) => sum + context - 1000, 0),
					cachedReadTokens, outputTokens: 4000, totalTokens: inputs.reduce((sum, context) => sum + context, 0) } } });
			continue;
		}
		if (text.startsWith("usage capture ")) {
			// Raw counters reported in issue #80, not inferred from the provider's mapping.
			const captures = JSON.parse(fs.readFileSync(new URL("./usage-captures.json", import.meta.url), "utf8"));
			const capture = captures.find((entry) => text === `usage capture ${entry.name}`);
			usageUpdate(0);
			for (const used of capture.updates) usageUpdate(used);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: capture.usage } });
			continue;
		}
		if (text === "usage overflow error") {
			usageUpdate(270000);
			send({ jsonrpc: "2.0", id, error: { code: -32603,
				message: "The input token count (1100000) exceeds the maximum number of tokens allowed (1000000)" } });
			continue;
		}
		if (text === "usage single") {
			usageUpdate(1600);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				usage: { inputTokens: 1000, cachedReadTokens: 400, outputTokens: 150, thoughtTokens: 50, totalTokens: 1200 } } });
			continue;
		}
		if (text === "usage single net" || text === "usage single net drift") {
			usageUpdate(text.endsWith("drift") ? 1300 : 1200);
			notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn",
				usage: { inputTokens: 600, cachedReadTokens: 400, outputTokens: 200, thoughtTokens: 50, totalTokens: 1200 } } });
			continue;
		}
		if (!continuing && text.includes("hang")) {
			session.hanging = id;
			continue;
		}
		if (!continuing && text.includes("permission")) {
			session.permission = id;
			finishBeforePiResult(session, id);
			send({
				jsonrpc: "2.0",
				id: `permission-${params.sessionId}`,
				method: "session/request_permission",
				params: {
					sessionId: params.sessionId,
					toolCall: { toolCallId: "native-tool-1", title: "Run native command", kind: "execute" },
					options: [
						{ optionId: "allow-once", name: "Allow once", kind: "allow_once" },
						{ optionId: "reject-once", name: "Reject", kind: "reject_once" },
					],
				},
			});
			continue;
		}
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking" } },
			},
		});
		send({
			jsonrpc: "2.0",
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
			},
		});
		send({
			jsonrpc: "2.0",
			id,
			result: {
				stopReason: "end_turn",
				...(scenario === "sdk-usage" ? {
					usage: { inputTokens: 17, outputTokens: 5, totalTokens: 22, cachedReadTokens: 3, thoughtTokens: 2 },
					_meta: { quota: { remaining: 12, limit: 20 } },
				} : { _meta: { quota: { token_count: { input_tokens: 7, output_tokens: 3 }, model_usage: [] } } }),
			},
		});
	} else {
		send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method ${method}` } });
	}
}

function finishBeforePiResult(session, id) {
	if (!scenario?.startsWith("late-")) return;
	// The real runtime's MCP deadline can expire while Pi is still executing the tool.
	setTimeout(() => {
		session.bridge = undefined;
		session.permission = undefined;
		send({ jsonrpc: "2.0", id, ...(scenario === "late-error"
			? { error: { code: -32603, message: "Prompt ended before the Pi result" } }
			: { result: { stopReason: "end_turn" } }) });
	}, 350);
}

function sessionModes(session, restored = false) {
	if (scenario === "no-mode-metadata") return undefined;
	const unavailable = scenario === "no-auto-edit-mode" ? "auto_edit"
		: scenario === "no-default-mode" || (restored && scenario === "no-default-on-restore") ? "default" : undefined;
	return { currentModeId: session.mode, availableModes: permissionIds(restored).filter((id) => id !== unavailable).map((id) => ({ id, name: id })) };
}

function permissionIds(restored = false) {
	const configured = (restored ? process.env.FAKE_AGENT_RESTORED_MODE_IDS : undefined) ?? process.env.FAKE_AGENT_MODE_IDS;
	return configured ? configured.split(",") : ["default", "auto_edit", "yolo"];
}

function sessionConfigOptions(session, restored = false) {
	return [
		{ id: "model-selector", name: "Model", category: "model", type: "select", currentValue: session.model,
			options: [{ group: "google", name: "Google", options: [
				{ value: "auto", name: "Auto" }, { value: "gemini-test", name: "Gemini Test" },
			] }] },
		...(effortSelector || (scenario === "config-options-disappearing-thought" && session.model === "auto")
			? [{ id: "thinking-level-selector", name: "Thinking", category: "thought_level", type: "select",
				currentValue: session.effort, options: ["low", "medium", "high"].map((value) => ({ value, name: value })) }]
			: []),
		{ id: "permission-selector", name: "Permissions", category: "mode", type: "select", currentValue: session.mode,
			options: permissionIds(restored).map((value) => ({ value, name: value })) },
	];
}

async function invokeMcpTool(server, text, onConnected, call = { name: "pi_echo", arguments: { text } }) {
	const headers = Object.fromEntries(server.headers.map((header) => [header.name, header.value]));
	const client = new Client({ name: "fake-gemini", version: "1" }, { capabilities: {} });
	const transport = new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } });
	try {
		await client.connect(transport);
		onConnected?.();
		const result = await client.callTool(call);
		return result.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
	} finally {
		await client.close();
	}
}
