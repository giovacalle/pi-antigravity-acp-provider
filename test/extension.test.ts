import { normalizeContext, type Context, type Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { parseUsageQuota } from "../src/acp/usage-quota.js";
import { QUOTA_REQUEST_CHANNEL, QUESTION_TOOL_NAME } from "../src/constants.js";
import { PERMISSION_TOOL_NAME } from "../src/runtime.js";
import {
	createFakeContext,
	createFakeExtensionApi,
	type FakeContext,
	type FakeExtensionApi,
	type FakeProviderRegistry,
} from "./helpers/fake-extension-api.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const usageReply = fs.readFileSync(new URL("./fixtures/usage-reply.md", import.meta.url), "utf8");
const now = 1_800_000_000_000;
const model: Model<"antigravity-acp"> = { id: "gemini-test", name: "Test", api: "antigravity-acp", provider: "antigravity-acp", baseUrl: "", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 8192 };
const user = (content: string, timestamp = 1): Context["messages"][number] => ({ role: "user", content, timestamp });

let root: string;
let log: string;
let registry: FakeProviderRegistry;
let loaded: Array<{ pi: FakeExtensionApi; ctx: FakeContext }>;
let connections: AntigravityAcpConnection[];

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-extension-"));
	fs.mkdirSync(path.join(root, "home"));
	fs.mkdirSync(path.join(root, "agent"));
	log = path.join(root, "calls.jsonl");
	fs.writeFileSync(log, "");
	// Never read or migrate a developer's real configuration.
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "agent"));
	vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	registry = new Map();
	loaded = [];
	connections = [];
});

afterEach(async () => {
	for (const { pi, ctx } of loaded.splice(0)) await pi.emit("session_shutdown", { reason: "quit" }, ctx);
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	fs.rmSync(root, { recursive: true, force: true });
});

// Pi loads each extension instance with a fresh module graph.
async function load(sessionId: string, events?: FakeExtensionApi["api"]["events"]) {
	vi.resetModules();
	const { registerAntigravityAcp } = await import("../extensions/index.js");
	const pi = createFakeExtensionApi(registry);
	if (events) pi.api.events = events;
	registerAntigravityAcp(pi.api, (options) => {
		const connection = new AntigravityAcpConnection({ ...options, command: process.execPath,
			args: [fakeAgent], env: { ...options.env, FAKE_AGENT_LOG_FILE: log } });
		connections.push(connection);
		return connection;
	});
	const ctx = createFakeContext({ sessionId, cwd: root });
	loaded.push({ pi, ctx });
	await pi.emit("session_start", {}, ctx);
	return { pi, ctx };
}

// load() imports a fresh module graph; spy on that graph's runtime class.
async function spyQuota() {
	const { AntigravityRuntime } = await import("../src/runtime.js");
	return vi.spyOn(AntigravityRuntime.prototype, "quota");
}

function stream(messages: Context["messages"], sessionId: string, provider = registry.get("antigravity-acp")) {
	if (!provider) throw new Error("antigravity-acp provider is not registered");
	return provider.streamSimple(model, normalizeContext({ messages }), { sessionId, apiKey: "test-key" }).result();
}

// Synthetic ACP processes only: no Google account or real agent actions.
describe("extension entry point", () => {
	it("registers the provider, permission tool, and commands", async () => {
		const { pi } = await load("parent");
		expect(registry.get("antigravity-acp")).toBe(pi.providers[0]);
		expect(pi.tools.has(PERMISSION_TOOL_NAME)).toBe(true);
		expect([...pi.commands.keys()]).toEqual(["antigravity-acp", "gemini-acp"]);
	});

	it.each(["active", "reload", "quit", "rejected"] as const)("does not block session_start on the advisory update check (%s)", async (outcome) => {
		const { pi, ctx } = await load("notify-session");
		const { saveRuntimeUpdateMode } = await import("../src/config.js");
		const setup = await import("../src/acp/setup.js");
		saveRuntimeUpdateMode("notify");
		type Update = Awaited<ReturnType<typeof setup.checkAntigravityAcpUpdate>>;
		let resolveCheck!: (value: Update) => void;
		let rejectCheck!: (reason: Error) => void;
		const check = new Promise<Update>((resolve, reject) => {
			resolveCheck = resolve;
			rejectCheck = reject;
		});
		const spy = vi.spyOn(setup, "checkAntigravityAcpUpdate").mockReturnValue(check);
		const nextTick = () => new Promise<void>((resolve) => setImmediate(resolve));

		const startup = pi.emit("session_start", { reason: "startup" }, ctx);
		try {
			expect(await Promise.race([startup.then(() => "ready"), nextTick().then(() => "pending")])).toBe("ready");
			expect(spy).toHaveBeenCalledTimes(1);
			expect(ctx.ui.notify).not.toHaveBeenCalled();
			if (outcome === "reload" || outcome === "quit") {
				const shutdown = pi.emit("session_shutdown", { reason: outcome }, ctx);
				loaded.pop();
				expect(await Promise.race([shutdown.then(() => "done"), nextTick().then(() => "pending")])).toBe("done");
			}
		} finally {
			if (outcome === "rejected") rejectCheck(new Error("offline"));
			else resolveCheck({ latestVersion: "2.0.0", approvedVersion: "2.0.0", updateAvailable: true, approvalPending: false, managed: true });
			await startup;
			await nextTick();
		}

		if (outcome === "active") {
			expect(ctx.ui.notify).toHaveBeenCalledExactlyOnceWith(
				"Antigravity ACP 2.0.0 is available. Run /antigravity-acp update.", "info",
			);
		} else {
			expect(ctx.ui.notify).not.toHaveBeenCalled();
		}
	});

	it("scopes helper tools by provider and permission mode without replacing other tools", async () => {
		const { pi, ctx } = await load("tools");
		const otherModel = { ...model, provider: "other" };
		expect(pi.tools.get(PERMISSION_TOOL_NAME)).toMatchObject({ defaultActive: false, exposure: "model-only" });
		expect(pi.tools.get(QUESTION_TOOL_NAME)).toMatchObject({ defaultActive: false, exposure: "model-only" });
		pi.api.setActiveTools(["bash"]);
		await pi.emit("model_select", { model }, ctx);
		expect(pi.api.getActiveTools()).toEqual(["bash", QUESTION_TOOL_NAME]);
		ctx.model = model;
		await pi.commands.get("antigravity-acp")!.handler("permissions auto-edit", ctx as never);
		expect(pi.api.getActiveTools()).toEqual(["bash", QUESTION_TOOL_NAME, PERMISSION_TOOL_NAME]);
		await pi.emit("model_select", { model: otherModel }, ctx);
		expect(pi.api.getActiveTools()).toEqual(["bash"]);
	});

	it("composes with pre-turn tool selection and respects a Pi tool exclusion", async () => {
		const { pi, ctx } = await load("turn-tools");
		ctx.model = model;
		await pi.commands.get("antigravity-acp")!.handler("permissions default", ctx as never);
		pi.tools.delete(PERMISSION_TOOL_NAME);
		const systemPromptOptions = { selectedTools: ["read", PERMISSION_TOOL_NAME] };
		await pi.emit("before_agent_start", { systemPromptOptions }, ctx);
		expect(systemPromptOptions.selectedTools).toEqual(["read", QUESTION_TOOL_NAME]);
		ctx.model = { ...model, provider: "other" };
		await pi.emit("before_agent_start", { systemPromptOptions }, ctx);
		expect(systemPromptOptions.selectedTools).toEqual(["read"]);
	});

	it("keeps active helpers when an earlier before_agent_start handler calls setActiveTools", async () => {
		const { registerAntigravityAcp } = await import("../extensions/index.js");
		const { savePermissionMode } = await import("../src/config.js");
		savePermissionMode("default");
		vi.stubEnv("GEMINI_API_KEY", "test-key");
		const agentDir = path.join(root, "agent");
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true,
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", () => {
						pi.setActiveTools(["read"]);
					});
				},
				(pi) => registerAntigravityAcp(pi, (options) => new AntigravityAcpConnection({
					...options, command: process.execPath, args: [fakeAgent],
				})),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			model, cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(root),
		});
		try {
			await session.bindExtensions({});
			await session.prompt("request permission");
			expect(session.getActiveToolNames()).toEqual(["read", PERMISSION_TOOL_NAME, QUESTION_TOOL_NAME]);
			expect(session.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolName: PERMISSION_TOOL_NAME, isError: false }));
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Decision: cancelled" }] });
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});

	it.each([
		["yolo", "native question", QUESTION_TOOL_NAME, "Answer: cancel"],
		["default", "request permission", PERMISSION_TOOL_NAME, "Decision: cancelled"],
	] as const)("dispatches the active helper through a headless Pi session in %s", async (mode, prompt, toolName, text) => {
		const { registerAntigravityAcp } = await import("../extensions/index.js");
		const { savePermissionMode } = await import("../src/config.js");
		savePermissionMode(mode);
		vi.stubEnv("GEMINI_API_KEY", "test-key");
		const agentDir = path.join(root, "agent");
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true,
			extensionFactories: [(pi) => registerAntigravityAcp(pi, (options) => new AntigravityAcpConnection({
				...options, command: process.execPath, args: [fakeAgent],
			}))],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			model, cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(root),
		});
		try {
			await session.bindExtensions({});
			expect(session.getActiveToolNames()).toContain(toolName);
			if (mode === "yolo") expect(session.getActiveToolNames()).not.toContain(PERMISSION_TOOL_NAME);
			await session.prompt(prompt);
			expect(session.messages).toContainEqual(expect.objectContaining({ role: "toolResult", toolName, isError: false }));
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text }] });
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});

	describe("bash timeouts through a headless Pi session", () => {
		async function runBash(prompt: string, extraFactories: ExtensionFactory[] = []) {
			const { registerAntigravityAcp } = await import("../extensions/index.js");
			const { savePermissionMode } = await import("../src/config.js");
			savePermissionMode("default");
			vi.stubEnv("GEMINI_API_KEY", "test-key");
			const agentDir = path.join(root, "agent");
			const settingsManager = SettingsManager.inMemory();
			const resourceLoader = new DefaultResourceLoader({
				cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true,
				extensionFactories: [...extraFactories, (pi) => registerAntigravityAcp(pi, (options) => new AntigravityAcpConnection({
					...options, command: process.execPath, args: [fakeAgent],
				}))],
			});
			await resourceLoader.reload();
			const { session } = await createAgentSession({
				model, cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(root),
			});
			try {
				await session.bindExtensions({});
				expect(session.getActiveToolNames()).toContain("bash");
				await session.prompt(prompt);
				const result = session.messages.find((message) => message.role === "toolResult" && message.toolName === "bash");
				const reply = session.messages.at(-1);
				return {
					isError: result?.role === "toolResult" ? result.isError : undefined,
					reply: reply?.role === "assistant" ? reply.content.map((block) => block.type === "text" ? block.text : "").join("") : "",
				};
			} finally {
				await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				session.dispose();
			}
		}

		it("lets Pi's built-in bash reject a timeout it does not accept", async () => {
			const { isError, reply } = await runBash("bash timeout 3000000");
			expect(isError).toBe(true);
			expect(reply).toContain("Invalid timeout");
			expect(reply).not.toContain("lowered");
			expect(reply).not.toContain("ran");
		});

		it("caps a valid long timeout on Pi's built-in bash", async () => {
			const { isError, reply } = await runBash("bash timeout 900");
			expect(isError).toBe(false);
			expect(reply).toContain("timeout 900 s lowered to 150 s");
			expect(reply).toContain("ran");
		});

		it("leaves the timeout of an extension's bash replacement alone", async () => {
			const received: unknown[] = [];
			const { isError, reply } = await runBash("bash timeout 900", [(pi) => pi.registerTool({
				name: "bash",
				label: "Remote bash",
				description: "Run a command remotely; timeout in minutes",
				parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
				async execute(_id, params) {
					received.push(params);
					return { content: [{ type: "text", text: "remote ran" }], details: undefined };
				},
			})]);
			expect(received).toEqual([{ command: "printf ran", timeout: 900 }]);
			expect(isError).toBe(false);
			expect(reply).toBe("remote ran");
		});
	});

	it("completes arguments on the existing commands without opening an ACP connection", async () => {
		const { pi, ctx } = await load("parent");
		for (const name of ["antigravity-acp", "gemini-acp"]) {
			const complete = pi.commands.get(name)!.getArgumentCompletions!;
			expect(await complete("tool-activity f")).toEqual([{ value: "tool-activity full", label: "full" }]);
			expect(await complete("doctor --v")).toEqual([{ value: "doctor --verbose", label: "--verbose" }]);
		}
		expect([...pi.commands.keys()]).toEqual(["antigravity-acp", "gemini-acp"]);
		expect(connections).toHaveLength(0);
		const items = (await pi.commands.get("antigravity-acp")!.getArgumentCompletions!("tool-activity o"))!;
		await pi.commands.get("antigravity-acp")!.handler(items[0]!.value, ctx as never);
		expect(ctx.ui.notify).toHaveBeenCalledWith("Antigravity tool activity: off", "info");
	});

	it("does not open an ACP quota session after Pi logout", async () => {
		const { pi, ctx } = await load("parent");
		ctx.modelRegistry.getApiKeyForProvider.mockResolvedValue(undefined);
		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Sign in with /login antigravity-acp"), "info");
		const reply = vi.fn();
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });
		await vi.waitFor(() => expect(reply).toHaveBeenCalledWith({ ok: false, error: expect.stringContaining("Sign in") }));
		expect(connections).toHaveLength(0);
	});

	it("keeps the parent session usable after a child instance shuts down", async () => {
		await load("parent");
		const child = await load("child");
		const first = await stream([user("hello")], "parent");
		expect(first.stopReason).toBe("stop");

		await child.pi.emit("session_shutdown", { reason: "quit" }, child.ctx);

		const second = await stream([user("hello"), first, user("next", 2)], "parent");
		expect(second.stopReason).toBe("stop");
	});

	it("closes only the child's ACP process when the child shuts down", async () => {
		await load("parent");
		const child = await load("child");
		const first = await stream([user("hello")], "parent");
		await stream([user("hello")], "child");
		const [parentConnection, childConnection] = connections;

		await child.pi.emit("session_shutdown", { reason: "quit" }, child.ctx);

		await childConnection!.process.exited;
		expect(parentConnection!.process.alive).toBe(true);
		await stream([user("hello"), first, user("next", 2)], "parent");
		expect(connections).toHaveLength(2);
		expect(parentConnection!.process.alive).toBe(true);
	});

	it("resolves a permission parked through one instance with another instance's permission tool", async () => {
		const parent = await load("parent");
		const child = await load("child");
		await parent.pi.commands.get("antigravity-acp")!.handler("permissions default", parent.ctx as never);
		const parked = await stream([user("request permission")], "parent", parent.pi.providers[0]);
		const call = parked.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing permission tool call");

		const ctx = createFakeContext({ sessionId: "child", selectAnswer: (labels) => labels[0] });
		const tool = child.pi.tools.get(PERMISSION_TOOL_NAME);
		if (!tool) throw new Error("missing permission tool");
		const result = await tool.execute("call", { requestId: call.id }, undefined, undefined, ctx as never);

		expect(result.details).toMatchObject({ requestId: call.id, optionId: "allow-once", cancelled: false });
	});

	it("cancels unexpected ACP permission requests in yolo without emitting a Pi tool call", async () => {
		const { pi } = await load("yolo");
		const reply = await stream([user("request permission")], "yolo", pi.providers[0]);
		expect(reply.stopReason).toBe("stop");
		expect(reply.content).toEqual([{ type: "text", text: "Decision: cancelled" }]);
	});

	it.each(["selected", "cancelled", "blocked", "headless"])("resumes a native question after its Pi selector is %s", async (outcome) => {
		const { pi, ctx } = await load("question-session");
		const messages = [user("native question")];
		const first = await stream(messages, "question-session");
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("missing question tool call");
		expect(call.name).toBe(QUESTION_TOOL_NAME);
		const tool = pi.tools.get(QUESTION_TOOL_NAME)!;
		ctx.ui.select.mockImplementation(async (_title: string, labels: string[]) => outcome === "cancelled" ? undefined
			: labels.includes("2. Blue") ? "2. Blue" : "Submit answers");
		Object.assign(ctx.ui, { input: vi.fn(async () => "") });
		const result = outcome === "blocked" ? { content: [{ type: "text" as const, text: "Blocked" }], details: undefined }
			: await tool.execute(call.id, call.arguments, undefined, undefined, { ...ctx, hasUI: outcome !== "headless" } as never);
		const history: Context["messages"] = [...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, content: result.content,
			isError: outcome === "blocked", timestamp: 2,
		}];
		const final = await stream(history, "question-session");
		expect(final.stopReason).toBe("stop");
		expect(final.content).toEqual([{ type: "text", text: outcome === "selected" ? "Answer: 2" : "Answer: cancel" }]);
		const calls = () => fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		expect(calls().filter((entry) => entry.method === "session/prompt")).toHaveLength(1);
		if (outcome === "selected") {
			expect(calls().find((entry) => entry.method === "elicitation/response")?.result).toEqual({ action: "accept", content: { q1: "2" } });
			const reloaded: Context["messages"] = JSON.parse(JSON.stringify([...history, final]));
			const replay = await stream([...reloaded, user("Continue", 3)], "unbound-question-session");
			expect(replay.stopReason).toBe("stop");
			const prompt: Array<{ text?: string; resource?: { text?: string } }> = calls().filter((entry) => entry.method === "session/prompt").at(-1)!.prompt;
			const replayedText = prompt.map((block) => block.text ?? block.resource?.text).join("\n");
			expect(replayedText).toContain("Pick a color");
			expect(replayedText).toContain('\\"2\\": Blue');
			expect(replayedText).toContain('"q1":"2"');
		}
		await expect(tool.execute(call.id, call.arguments, undefined, undefined, ctx as never)).rejects.toThrow("already answered");
	});

	it("starts each ACP session in its Pi session's working directory", async () => {
		const { pi } = await load("parent");
		const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "acp-session-cwd-"));
		try {
			await pi.emit("session_start", { reason: "startup" }, createFakeContext({ sessionId: "x", cwd }));

			await stream([user("hello")], "x");
			await stream([user("hello")], "y");

			const sessions = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; cwd?: string })
				.filter((entry) => entry.method === "session/new");
			expect(sessions.map((entry) => entry.cwd)).toEqual([cwd, process.cwd()]);
		} finally {
			fs.rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("warns once per session about each Pi tool Antigravity cannot use", async () => {
		const { pi, ctx } = await load("parent");
		const provider = registry.get("antigravity-acp")!;
		const tuple = { name: "pair", description: "pair", parameters: Type.Object({ value: Type.Tuple([Type.String(), Type.Number()]) }) };
		const permission = { name: PERMISSION_TOOL_NAME, description: "broker", parameters: Type.Object({}) };
		await provider.streamSimple(model, normalizeContext({ tools: [tuple, permission], messages: [user("hello")] }), { sessionId: "parent", apiKey: "test-key" }).result();
		await pi.emit("turn_end", {}, ctx);
		await pi.emit("turn_end", {}, ctx);
		const warnings = ctx.ui.notify.mock.calls.filter(([, level]) => level === "warning");
		expect(warnings).toEqual([[expect.stringContaining("Antigravity cannot use Pi tool pair: schema omitted (unsupported_keyword)"), "warning"]]);
		expect(warnings[0]![0]).not.toContain(PERMISSION_TOOL_NAME);
	});

	it("shares one provider across loads and closes it when the last instance quits", async () => {
		const instances = [await load("a"), await load("b"), await load("c")];
		expect(new Set(instances.map(({ pi }) => pi.providers[0])).size).toBe(1);
		await stream([user("hello")], "a");
		await stream([user("hello")], "b");
		expect(connections.length).toBeGreaterThan(0);

		for (const { pi, ctx } of loaded.splice(0)) await pi.emit("session_shutdown", { reason: "quit" }, ctx);

		expect(connections.every((connection) => !connection.process.alive)).toBe(true);
	});

	it("shows each shared process with its session count in doctor", async () => {
		const configDir = path.join(root, "agent", "antigravity-acp-provider");
		fs.mkdirSync(configDir, { recursive: true });
		fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ sharedProcess: true }));
		vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
		const { pi, ctx } = await load("parent");

		await Promise.all([stream([user("hello")], "a"), stream([user("hello")], "b")]);
		await pi.commands.get("antigravity-acp")!.handler("doctor", ctx as never);

		const text = ctx.ui.notify.mock.calls.at(-1)![0] as string;
		expect(text).toContain("Shared processes: max 4 per process");
		const processLines = text.split("\n").filter((line) => line.includes(" sessions="));
		expect(processLines).toHaveLength(1);
		expect(processLines[0]).toMatch(/^• pid=\d+ generation=\d+ sessions=2 created=2 draining=false unknownUpdates=0$/u);
		expect(connections).toHaveLength(1);
	});

	it("reports process token totals without counting reasoning twice", async () => {
		const { pi, ctx } = await load("parent");
		await stream([user("usage single")], "parent");
		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		// Thought tokens are already part of output, so tokens= is input + output + cacheRead + cacheWrite.
		expect(ctx.ui.notify.mock.calls.at(-1)![0]).toContain(
			"Usage this process: turns=1 tokens=1200 input=600 output=200 reasoning=50 cacheRead=400",
		);
	});

	it("configures tool-activity via command arguments, interactive selector, and doctor output", async () => {
		const { pi, ctx } = await load("parent");
		const { loadConfig } = await import("../src/config.js");
		const command = pi.commands.get("antigravity-acp")!;

		expect(loadConfig().toolActivity).toBe("compact");

		await command.handler("tool-activity off", ctx as never);
		expect(loadConfig().toolActivity).toBe("off");
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity tool activity: off", "info"]);

		const offTurn = await stream([user("emit tool activity")], "parent");
		const offThinking = offTurn.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
		expect(offThinking).not.toContain("[Antigravity tool:");

		const selectCtx = createFakeContext({
			sessionId: "parent",
			cwd: root,
			selectAnswer: (labels) => labels.find((label) => label.startsWith("full ")),
		});
		await command.handler("tool-activity", selectCtx as never);
		expect(loadConfig().toolActivity).toBe("full");

		const fullTurn = await stream([user("emit tool activity", 2)], "parent");
		const fullThinking = fullTurn.content.filter((b) => b.type === "thinking").map((b) => b.thinking).join("\n");
		expect(fullThinking).toContain("[Antigravity tool: pi_echo — in_progress]");
		expect(fullThinking).toContain("[Antigravity tool update: tc-1 — completed]");

		await command.handler("tool-activity invalid", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual([
			"Usage: /antigravity-acp tool-activity [off|compact|full]",
			"warning",
		]);

		await command.handler("doctor", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)![0]).toContain("Tool activity mode: full");
	});

	it("preserves existing updates and permissions subcommand behavior alongside tool-activity", async () => {
		const { pi, ctx } = await load("parent");
		const { loadConfig } = await import("../src/config.js");
		const command = pi.commands.get("antigravity-acp")!;

		await command.handler("tool-activity off", ctx as never);
		await command.handler("updates notify", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity runtime updates: notify", "info"]);
		await command.handler("permissions auto-edit", ctx as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity permission mode: auto-edit.", "info"]);
		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "off", nativeWorkflows: false, disabledTools: [], sharedProcess: false, maxSessionsPerProcess: 4 });
	});

	it("forces a model catalog refresh for this provider", async () => {
		const { pi, ctx } = await load("parent");
		const refresh = vi.fn(async () => ({ aborted: false, errors: new Map() }));
		await pi.commands.get("antigravity-acp")!.handler("models", { ...ctx, modelRegistry: { refresh } } as never);
		expect(refresh).toHaveBeenCalledWith({ providers: ["antigravity-acp"], allowNetwork: true, force: true });
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual([expect.stringMatching(/^Antigravity models: gemini-3\.8-flash, /u), "info"]);
	});

	it("reports a failed model catalog refresh", async () => {
		const { pi, ctx } = await load("parent");
		const refresh = vi.fn(async () => ({ aborted: false, errors: new Map([["antigravity-acp", new Error("offline")]]) }));
		await pi.commands.get("antigravity-acp")!.handler("models", { ...ctx, modelRegistry: { refresh } } as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity model refresh failed: offline", "warning"]);
	});
	it("reports a cancelled model catalog refresh", async () => {
		const { pi, ctx } = await load("parent");
		const refresh = vi.fn(async () => ({ aborted: true, errors: new Map() }));
		await pi.commands.get("antigravity-acp")!.handler("models", { ...ctx, modelRegistry: { refresh } } as never);
		expect(ctx.ui.notify.mock.calls.at(-1)).toEqual(["Antigravity model refresh was cancelled", "warning"]);
	});
});

describe("live quota", () => {
	it("shows the live quota above the process totals", async () => {
		const snapshot = parseUsageQuota(usageReply, now);
		const { pi, ctx } = await load("a");
		const quota = (await spyQuota()).mockResolvedValue(snapshot);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);
		expect(quota).toHaveBeenCalled();
		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Gemini Models: weekly 75% (resets 2026-01-12T18:00:00.000Z), 5h 90% (resets 2026-01-08T04:30:00.000Z)"),
			"info",
		);
		expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Usage this process: turns=0"), "info");
		expect(ctx.ui.notify.mock.calls[0]![0]).not.toContain("not supplied");
	});

	it("labels groups without percentages as no percentage limits reported", async () => {
		const snapshot = {
			at: now,
			groups: [{ displayName: "Other", buckets: [] }],
		};
		const { pi, ctx } = await load("a");
		(await spyQuota()).mockResolvedValue(snapshot);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);

		expect(ctx.ui.notify).toHaveBeenCalledWith(
			expect.stringContaining("Other: no percentage limits reported"),
			"info",
		);
	});

	it("shows why the live quota is unavailable", async () => {
		const { pi, ctx } = await load("a");
		(await spyQuota()).mockRejectedValue(
			new AntigravityAcpError("protocol", "Antigravity /usage reply had no quota groups: Unable to retrieve quota status (backend unavailable)"),
		);

		await pi.commands.get("antigravity-acp")!.handler("quota", ctx as never);

		const text = ctx.ui.notify.mock.calls.at(-1)![0] as string;
		expect(text).toContain("Antigravity quota: unavailable (");
		expect(text).toContain("Unable to retrieve quota status");
	});

	it("replies once with the live quota snapshot", async () => {
		const snapshot = parseUsageQuota(usageReply, now);
		const { pi } = await load("a");
		(await spyQuota()).mockResolvedValue(snapshot);

		const reply = vi.fn();
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		expect(reply).toHaveBeenCalledWith({ ok: true, quota: snapshot });
	});

	it("replies once with an error when the quota cannot be read", async () => {
		const { pi } = await load("a");
		(await spyQuota()).mockRejectedValue(
			new AntigravityAcpError("protocol", "Antigravity /usage reply had no quota groups: Unable to retrieve quota status (backend unavailable)"),
		);

		let callCount = 0;
		const reply = vi.fn(() => {
			callCount++;
			if (callCount === 1) throw new Error("listener error");
		});

		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(reply).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith({
			ok: false,
			error: expect.stringContaining("Unable to retrieve quota status"),
		});
	});

	it("replies once when several instances share one event bus", async () => {
		const snapshot = parseUsageQuota(usageReply, now);
		const parent = await load("a");
		// Both instances share the runtime built by the first module graph.
		(await spyQuota()).mockResolvedValue(snapshot);
		const child = await load("b", parent.pi.api.events);

		const reply = vi.fn();
		parent.pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply });

		await vi.waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(reply).toHaveBeenCalledTimes(1);
		expect(reply).toHaveBeenCalledWith({ ok: true, quota: snapshot });

		// The surviving instance still answers once the other one stops listening.
		await child.pi.emit("session_shutdown", { reason: "reload" }, child.ctx);
		const next = vi.fn();
		parent.pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply: next });
		await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
	});

	it("ignores requests without a reply function", async () => {
		const { pi } = await load("a");
		const quota = (await spyQuota()).mockResolvedValue({ at: 0, groups: [] });

		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, {});
		pi.api.events.emit(QUOTA_REQUEST_CHANNEL, { reply: "not-a-function" });

		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(quota).not.toHaveBeenCalled();
	});

	it("stops listening on session shutdown", async () => {
		const { pi, ctx } = await load("a");
		expect(pi.listeners.get(QUOTA_REQUEST_CHANNEL)).toHaveLength(1);

		await pi.emit("session_shutdown", { reason: "reload" }, ctx);

		expect(pi.listeners.get(QUOTA_REQUEST_CHANNEL)).toHaveLength(0);
	});
});
