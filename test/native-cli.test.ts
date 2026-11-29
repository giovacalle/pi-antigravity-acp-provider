import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAntigravityAcp } from "../extensions/index.js";
import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { NATIVE_AUTH_GUIDANCE, NATIVE_PROVIDER_ID } from "../src/acp/native-cli.js";
import { createAntigravityProvider } from "../src/provider.js";
import { projectModels } from "../src/models.js";
import { AntigravityRuntime } from "../src/runtime.js";
import { runSetupWizard } from "../src/wizard.js";

const model = { ...projectModels([{ modelId: "gemini-test", name: "Gemini Test" }])[0]!, provider: "antigravity-acp-cli" };
const fixture = new URL("./fixtures/fake-agent.mjs", import.meta.url).href;
const echoTools = [{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) }];
let root: string;
let callsFile: string;
let argvFile: string;
let runtime: AntigravityRuntime | undefined;

beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "native-agy-")));
	callsFile = path.join(root, "calls.jsonl");
	argvFile = path.join(root, "argv.jsonl");
	vi.stubEnv("PI_CODING_AGENT_DIR", path.join(root, "pi"));
	vi.stubEnv("GEMINI_HOME", path.join(root, "cli-home"));
	vi.stubEnv("AGY_ACP_FORCE_FILE_STORAGE", undefined);
	vi.stubEnv("FAKE_AGENT_LOG_FILE", callsFile);
	vi.stubEnv("FAKE_AGENT_MODE_IDS", "default,accept-edits,auto,plan");
	vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No registry requests expected")));
});

afterEach(async () => {
	await runtime?.close();
	runtime = undefined;
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function installFakeCli(scenario: "native-cli" | "no-mcp" = "native-cli"): string {
	const executable = path.join(root, "agy with spaces");
	fs.writeFileSync(executable, `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify({
	args, cwd: process.cwd(), home: process.env.GEMINI_HOME,
	forceStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE
}) + "\\n");
if (args[0] !== "acp" || args.length > 2 || (args.length === 2 && args[1] !== "--dangerously-skip-permissions")) process.exit(1);
process.argv[2] = ${JSON.stringify(scenario)};
import(${JSON.stringify(fixture)});
`, { mode: 0o700 });
	return executable;
}

function records(file: string) {
	return fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

describe("explicit native agy ACP", () => {
	it.skipIf(process.platform === "win32")("uses host auth, bridges Pi tools without an MCP advertisement, and launches yolo", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("AGY_ACP_BIN", fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url)));
		runtime = new AntigravityRuntime();
		const { provider } = createAntigravityProvider(runtime);
		expect(provider.id).toBe(model.provider);
		expect(provider.getModels().every((entry) => entry.provider === model.provider)).toBe(true);
		const auth = await provider.auth?.apiKey?.resolve({
			ctx: { env: async () => undefined, fileExists: async () => false }, signal: new AbortController().signal,
		});
		expect(auth).toEqual({ auth: {}, source: "agy CLI" });
		await expect(runtime.discoverModels(undefined)).resolves.toContainEqual(expect.objectContaining({ modelId: model.id }));

		const workspace = path.join(root, "workspace");
		fs.mkdirSync(workspace);
		runtime.setSessionCwd("native-session", workspace);
		const messages = [{ role: "user" as const, content: "use bridge", timestamp: 1 }];
		const options = { sessionId: "native-session", apiKey: "stale-Pi-key" };
		const first = await runtime.stream(model, { messages, tools: echoTools }, options).stream.result();
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("expected a bridged tool call");
		expect(call).toMatchObject({ name: "echo", arguments: { text: "from gemini" } });
		const result = await runtime.stream(model, { messages: [...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 2, isError: false,
			content: [{ type: "text", text: "Pi echoed" }],
		}], tools: echoTools }, options).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toContainEqual({ type: "text", text: "Pi echoed" });
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			modelId: model.id, confirmedPermissionMode: "yolo", confirmedAcpModeId: "default", mcpHttp: true,
			omittedTools: [],
		});
		const argv = records(argvFile);
		expect(argv[0]?.args).toEqual(["acp"]); // Catalog discovery does not need privileged permissions.
		expect(argv.at(-1)).toEqual({
			args: ["acp", "--dangerously-skip-permissions"], cwd: workspace, home: path.join(root, "cli-home"),
		});
		const calls = records(callsFile);
		expect(calls.map((call) => call.method)).not.toContain("authenticate");
		expect(calls.filter((call) => call.method === "session/new").at(-1)).toMatchObject({
			params: { cwd: workspace, mcpServers: [{ name: "pi-bridge", type: "http" }] },
		});
		expect(calls.find((call) => call.method === "session/prompt")?.mode).toBe("default");
		expect(fetch).not.toHaveBeenCalled();
		await expect(runtime.logout()).rejects.toThrow("Sign in or switch accounts in agy");
	});

	it.skipIf(process.platform === "win32")("respects an explicit HTTP MCP opt-out by the native CLI", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli("no-mcp"));
		runtime = new AntigravityRuntime();
		const result = await runtime.stream(model, {
			messages: [{ role: "user", content: "use bridge", timestamp: 1 }], tools: echoTools,
		}, { sessionId: "native-no-mcp" }).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(records(callsFile).find((call) => call.method === "session/new")).toMatchObject({ params: { mcpServers: [] } });
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			mcpHttp: false, omittedTools: [{ name: "echo", reason: "Agent did not advertise MCP over HTTP" }],
		});
	});

	it.skipIf(process.platform === "win32")("relaunches when toggling yolo but switches between default and accept-edits in a warm session", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		runtime = new AntigravityRuntime(undefined, "default");
		const active = runtime;
		const prompt = () => active.stream(model, {
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		}, { sessionId: "mode-switch" }).stream.result();

		expect((await prompt()).stopReason).toBe("stop");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			confirmedPermissionMode: "default", confirmedAcpModeId: "default",
		});
		await runtime.setPermissionMode("auto_edit");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({
			confirmedPermissionMode: "auto_edit", confirmedAcpModeId: "accept-edits",
		});
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp"]]);
		await runtime.setPermissionMode("yolo");
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect((await prompt()).stopReason).toBe("stop");
		await runtime.setPermissionMode("default");
		expect((await runtime.snapshot()).bindings).toBe(0);
		expect((await prompt()).stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([
			["acp"], ["acp", "--dangerously-skip-permissions"], ["acp"],
		]);
	});

	it.skipIf(process.platform === "win32")("shares a native process only between sessions launched with the same yolo flag", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		runtime = new AntigravityRuntime(undefined, "default", undefined, { sharedProcess: true });
		const active = runtime;
		const prompt = (sessionId: string) => active.stream(model, {
			messages: [{ role: "user", content: "hello", timestamp: 1 }],
		}, { sessionId }).stream.result();

		expect((await prompt("shared-a")).stopReason).toBe("stop");
		expect((await prompt("shared-b")).stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp"]]);

		// The launch flag cannot change on a live process, so yolo sessions get their own.
		await runtime.setPermissionMode("yolo");
		expect((await prompt("shared-a")).stopReason).toBe("stop");
		expect((await prompt("shared-b")).stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp"], ["acp", "--dangerously-skip-permissions"]]);
		expect((await runtime.snapshot()).processes).toHaveLength(2);
		expect((await runtime.snapshot()).processes.every((process) => process.confirmedPermissionMode === "yolo")).toBe(true);
	});

	it.skipIf(process.platform === "win32")("closes a shared yolo process with a parked tool call when leaving yolo", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		const connections: AntigravityAcpConnection[] = [];
		runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection(options);
			connections.push(connection);
			return connection;
		}, "yolo", undefined, { sharedProcess: true });
		const messages = [{ role: "user" as const, content: "use bridge", timestamp: 1 }];
		const options = { sessionId: "shared-parked-mode-switch" };
		const first = await runtime.stream(model, { messages, tools: echoTools }, options).stream.result();
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("expected a bridged tool call");
		expect(connections[0]?.process.alive).toBe(true);

		// A pooled yolo process must not idle on with an abandoned turn that still bypasses approval.
		await runtime.setPermissionMode("default");
		await vi.waitFor(() => expect(connections[0]?.process.alive).toBe(false));
		expect((await runtime.snapshot()).bindings).toBe(0);
		const result = await runtime.stream(model, { messages: [...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 2, isError: false,
			content: [{ type: "text", text: "Late tool result" }],
		}], tools: echoTools }, options).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp", "--dangerously-skip-permissions"], ["acp"]]);
	});

	it.skipIf(process.platform === "win32")("closes the yolo process with a parked tool call before continuing under default", async () => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		const connections: AntigravityAcpConnection[] = [];
		runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection(options);
			connections.push(connection);
			return connection;
		});
		const messages = [{ role: "user" as const, content: "use bridge", timestamp: 1 }];
		const options = { sessionId: "parked-mode-switch" };
		const first = await runtime.stream(model, { messages, tools: echoTools }, options).stream.result();
		expect(first.stopReason).toBe("toolUse");
		const call = first.content.find((block) => block.type === "toolCall");
		if (!call) throw new Error("expected a bridged tool call");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({ confirmedPermissionMode: "yolo", waitingForTools: 1 });
		expect(connections[0]?.process.alive).toBe(true);

		await runtime.setPermissionMode("default");
		expect(connections[0]?.process.alive).toBe(false);
		expect((await runtime.snapshot()).bindings).toBe(0);
		const result = await runtime.stream(model, { messages: [...messages, first, {
			role: "toolResult", toolCallId: call.id, toolName: call.name, timestamp: 2, isError: false,
			content: [{ type: "text", text: "Late tool result" }],
		}], tools: echoTools }, options).stream.result();
		expect(result.stopReason).toBe("stop");
		expect(records(argvFile).map(({ args }) => args)).toEqual([["acp", "--dangerously-skip-permissions"], ["acp"]]);
		const prompts = records(callsFile).filter((call) => call.method === "session/prompt");
		expect(prompts).toHaveLength(2);
		expect(JSON.stringify(prompts[1]?.prompt)).toContain("Late tool result");
		expect((await runtime.snapshot()).processes[0]).toMatchObject({ confirmedPermissionMode: "default" });
	});

	it.skipIf(process.platform === "win32").each([
		["default", "default"], ["yolo", "default"], ["auto_edit", "auto_edit"],
	] as const)("refuses to prompt with %s when the native server cannot negotiate it", async (mode, acpPolicy) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("FAKE_AGENT_MODE_IDS", "auto,plan");
		runtime = new AntigravityRuntime(undefined, mode);
		const result = await runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }).stream.result();
		expect(result.errorMessage).toContain(`did not advertise permission mode '${acpPolicy}'`);
		expect(records(callsFile).map((call) => call.method)).not.toContain("session/prompt");
	});

	it.skipIf(process.platform === "win32").each([false, true])("opens and prompts through Pi without a Pi API key (stale OAuth record: %s)", async (staleOAuth) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		vi.stubEnv("GEMINI_API_KEY", undefined);
		const agentDir = path.join(root, "pi");
		fs.mkdirSync(agentDir);
		if (staleOAuth) {
			fs.writeFileSync(path.join(agentDir, "auth.json"), JSON.stringify({
				"antigravity-acp": { type: "oauth", access: "stale-marker", refresh: "stale-marker", expires: 1 },
			}));
		}
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: root, agentDir, settingsManager, noExtensions: true, noSkills: true,
			extensionFactories: [(pi) => registerAntigravityAcp(pi)],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			model, cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(root),
		});
		try {
			await session.bindExtensions({});
			await session.setModel(model);
			await session.prompt("hello");
			expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(records(callsFile).map((call) => call.method)).not.toContain("authenticate");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		}
	});

	it("does not fall back to the standalone or managed runtime if the explicit CLI path is invalid", async () => {
		vi.stubEnv("AGY_ACP_CLI", "");
		vi.stubEnv("AGY_ACP_BIN", process.execPath);
		runtime = new AntigravityRuntime();
		const result = await runtime.stream(model, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }).stream.result();
		expect(result.errorMessage).toContain("AGY_ACP_CLI must be the absolute path");
		expect(fetch).not.toHaveBeenCalled();
		expect(fs.existsSync(path.join(root, "pi", "antigravity-acp-provider", "gemini"))).toBe(false);
	});

	it.skipIf(process.platform === "win32").each([
		["yolo", "yolo"], ["default", "default"], ["auto_edit", "auto-edit"],
	] as const)("refreshes Pi's model catalog on native CLI setup and reports %s", async (mode, label) => {
		vi.stubEnv("AGY_ACP_CLI", installFakeCli());
		runtime = new AntigravityRuntime(undefined, mode);
		const notify = vi.fn();
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		await runSetupWizard({ ui: { notify }, modelRegistry: { refresh } } as never, runtime);
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: true, providers: [NATIVE_PROVIDER_ID], force: true });
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Models discovered:"), "info");
		expect(notify).toHaveBeenLastCalledWith(expect.stringContaining(`Permission mode: ${label}.`), "info");
	});

	it.skipIf(process.platform === "win32")("omits native auth guidance on spawn errors", async () => {
		vi.stubEnv("AGY_ACP_CLI", "/nonexistent/agy");
		runtime = new AntigravityRuntime();
		const notify = vi.fn();
		const refresh = vi.fn();
		await runSetupWizard({ ui: { notify }, modelRegistry: { refresh } } as never, runtime);
		expect(notify).toHaveBeenLastCalledWith(
			expect.stringContaining("AGY_ACP_CLI must be the absolute path"),
			"error",
		);
		expect(notify.mock.calls.at(-1)?.[0]).not.toContain(NATIVE_AUTH_GUIDANCE);
	});
});
