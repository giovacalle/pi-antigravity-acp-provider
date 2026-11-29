import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { findSessionSelector, sessionModels, sessionModes } from "../src/acp/session-state.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

describe("AntigravityAcpConnection", () => {
	it("merges caller _meta into the tool filter on session setup", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-connection-meta-"));
		const log = path.join(root, "calls.jsonl");
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "config-options"],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: log }, nativeWorkflows: false,
		});
		try {
			const session = await connection.newSession(process.cwd(), undefined, [], { antigravity: { x: 1 }, other: true });
			await connection.resumeSession(session.sessionId, process.cwd(), [], undefined, { antigravity: { x: 2 } });
			await connection.loadSession(session.sessionId, process.cwd(), [], undefined, { antigravity: { disabledTools: [] } });
			await connection.newSession(process.cwd());
			const entries = fs.readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; params?: { _meta?: unknown } })
				.filter((entry) => ["session/new", "session/resume", "session/load"].includes(entry.method));
			expect(entries.map((entry) => entry.params?._meta)).toEqual([
				{ other: true, antigravity: { disabledTools: ["run_workflow"], x: 1 } },
				{ antigravity: { disabledTools: ["run_workflow"], x: 2 } },
				{ antigravity: { disabledTools: [] } },
				{ antigravity: { disabledTools: ["run_workflow"] } },
			]);
		} finally {
			await connection.close();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("ignores known browser-launch stdout noise", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "browser-noise"],
		});
		try {
			await expect(connection.initialize()).resolves.toMatchObject({
				agentInfo: { name: "fake-gemini" },
			});
			expect(connection.process.ignoredStdoutNoiseLines).toBe(1);
		} finally {
			await connection.close();
		}
	});

	it("marks the connection closed immediately upon close() even while the child process is alive", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
		});
		const realClose = connection.process.close.bind(connection.process);
		let releaseClose!: () => void;
		const closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		connection.process.close = async () => {
			await closeGate;
			await realClose();
		};
		try {
			await connection.initialize();
			expect(connection.closed).toBe(false);
			const closing = connection.close();
			expect(connection.closed).toBe(true);
			expect(connection.process.alive).toBe(true);
			releaseClose();
			await closing;
			expect(connection.process.alive).toBe(false);
		} finally {
			releaseClose?.();
			await realClose();
		}
	});

	it("marks the connection closed on protocol error", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
			expect(connection.closed).toBe(true);
		} finally {
			await connection.close();
		}
	});

	it("rejects malformed output without an unhandled SDK receive rejection", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});

	it("rejects promptly and quietly when the agent exits before a request", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "exit-after-initialize"],
			operationTimeoutMs: 5_000,
		});
		try {
			await connection.initialize();
			await connection.process.exited;
			const started = Date.now();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).not.toContain("write after end");
			expect(Date.now() - started).toBeLessThan(500);
			expect(
				errorSpy.mock.calls.some((call) => String(call[0]).includes("ACP write error")),
			).toBe(false);
		} finally {
			errorSpy.mockRestore();
			await connection.close();
		}
	});

	it("reports a session timeout without leaking an unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "session-timeout"],
			operationTimeoutMs: 25,
		});
		try {
			await connection.initialize();
			await expect(connection.newSession(process.cwd())).rejects.toThrow(
				"Antigravity ACP session/new timed out after 25ms",
			);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await connection.close();
		}
	});

	it("includes safe structured details in ACP errors", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "internal-error"],
		});
		try {
			await connection.initialize();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Internal error: Permission denied: localharness_external",
			);
			expect((error as Error).message).toContain("api_key=<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	it("uses stable grouped config options for discovery, model/mode selection and restoration", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "config-options"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			expect(session.models).toBeUndefined();
			expect(sessionModels(session)?.availableModels).toEqual([
				{ modelId: "auto", name: "Auto" }, { modelId: "gemini-test", name: "Gemini Test" },
			]);
			await connection.setModel(session.sessionId, "gemini-test");
			await connection.setMode(session.sessionId, "yolo");
			const resumed = await connection.resumeSession(session.sessionId, process.cwd());
			expect(sessionModels(resumed)?.currentModelId).toBe("gemini-test");
			expect(sessionModes(resumed)?.currentModeId).toBe("yolo");
			const loaded = await connection.loadSession(session.sessionId, process.cwd());
			expect(sessionModels(loaded)?.currentModelId).toBe("gemini-test");
		} finally {
			await connection.close();
		}
	});

	it("rejects when changing the base model removes the thought_level selector before effort can be confirmed", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "config-options-disappearing-thought"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await expect(connection.setModel(session.sessionId, "gemini-test-low")).rejects.toThrow(
				"Antigravity did not confirm the requested thought_level selection",
			);
		} finally {
			await connection.close();
		}
	});

	it("sends the base model id and the tier on the server's own selector", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "effort-selector"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await connection.setModel(session.sessionId, "gemini-test-low");
			const state = connection.getSessionState(session.sessionId);
			expect(sessionModels(state)?.currentModelId).toBe("gemini-test-low");
			expect(findSessionSelector(state, "thought_level")?.currentValue).toBe("low");
		} finally {
			await connection.close();
		}
	});

	it("falls back to the draft set_model when the model selector ignores the id", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "legacy-set-model"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await connection.setModel(session.sessionId, "gemini-test-high");
			const resumed = await connection.resumeSession(session.sessionId, process.cwd());
			expect(sessionModels(resumed)?.currentModelId).toBe("gemini-test-high");
		} finally {
			await connection.close();
		}
	});

	it.each(["stream progress", "native work"])("keeps an active %s turn alive beyond the idle budget", async (text) => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], env: { ...process.env, FAKE_PROGRESS_STEP_MS: "60" }, promptIdleTimeoutMs: 300, promptWorkIdleTimeoutMs: 1500 });
		try {
			const session = await connection.newSession(process.cwd());
			expect((await connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text }] })).stopReason).toBe("end_turn");
			expect(connection.process.alive).toBe(true);
		} finally { await connection.close(); }
	});

	it("bounds native tools that never report completion", async () => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], promptIdleTimeoutMs: 300, promptWorkIdleTimeoutMs: 600 });
		try {
			const session = await connection.newSession(process.cwd());
			await expect(connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "native stuck" }] })).rejects.toThrow("no tool/permission progress for 600ms");
			await connection.process.exited;
			expect(connection.process.alive).toBe(false);
		} finally { await connection.close(); }
	});

	it("holds a parked Pi call until release, then detects a silent prompt", async () => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], promptIdleTimeoutMs: 100, promptWorkIdleTimeoutMs: 1000 });
		try {
			const session = await connection.newSession(process.cwd());
			const pending = connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hang" }] });
			const rejection = expect(pending).rejects.toThrow("no progress for 100ms");
			const release = connection.holdPromptWatchdog(session.sessionId);
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(connection.process.alive).toBe(true);
			release(); release(); await rejection;
		} finally { await connection.close(); }
	});

	it("surfaces redacted stderrTail on prompt watchdog and operation timeouts", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			promptIdleTimeoutMs: 40,
		});
		try {
			await connection.initialize();
			const session = await connection.newSession(process.cwd());
			connection.process.child.stderr.push(
				"WARNING: System step error (HTTP 502): The model is currently unreachable. api_key=AIza1234567890abcdefghijkl\n",
			);
			const error = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hang" }],
			}).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Antigravity ACP session/prompt timed out: no progress for 40ms: WARNING: System step error (HTTP 502): The model is currently unreachable.",
			);
			expect((error as Error).message).toContain("<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	describe("when agy silently retries 429 RESOURCE_EXHAUSTED", () => {
		const exhaustedAgent = (stepMs = 20) => new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent, "resource-exhausted"], env: { ...process.env, FAKE_RETRY_STEP_MS: String(stepMs) } });
		const prompt = (connection: AntigravityAcpConnection, sessionId: string, text: string, signal?: AbortSignal) =>
			connection.prompt({ sessionId, prompt: [{ type: "text", text }] }, signal);

		it("fails the prompt fast with a redacted quota error", async () => {
			const connection = exhaustedAgent();
			try {
				const session = await connection.newSession(process.cwd());
				const started = Date.now();
				const error = await prompt(connection, session.sessionId, "Reply with exactly: PONG").catch((cause: unknown) => cause);
				expect(Date.now() - started).toBeLessThan(2_000);
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("quota");
				expect((error as Error).message).toBe(
					"Antigravity quota exceeded: the model path refused requests with HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); agy retried 3 times, next retry in 10.74s, without a reply. Retry later or switch to another provider.",
				);
				await connection.process.exited;
				expect(connection.process.alive).toBe(false);
				expect(connection.process.stderrTail).toContain("access_token=<redacted>");
				expect(connection.process.stderrTail).not.toContain("ya29.fake-secret-access-token");
			} finally { await connection.close(); }
		});

		it.each([
			"retries 1",
			"retries 2",
			"retries 0 with the model name on stderr",
			"echo Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED retries 0",
		])("completes a turn that recovers: %s", async (text) => {
			const updates: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, text)).stopReason).toBe("end_turn");
				expect(updates).toEqual(["agent_message_chunk"]);
				expect(connection.process.alive).toBe(true);
			} finally { await connection.close(); }
		});

		it("starts the retry count over once the model streams an update", async () => {
			const updates: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "retries 2 progress")).stopReason).toBe("end_turn");
				expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
			} finally { await connection.close(); }
		});

		it("starts the retry count over once agy asks for permission", async () => {
			const updates: string[] = [];
			let permissions = 0;
			const connection = exhaustedAgent();
			connection.setHandlers({
				onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); },
				onPermission: async () => { permissions++; return { outcome: { outcome: "selected", optionId: "allow-once" } }; },
			});
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "retries 2 permission")).stopReason).toBe("end_turn");
				expect(permissions).toBe(1);
				expect(updates).toEqual(["agent_message_chunk"]);
			} finally { await connection.close(); }
		});

		it("still cancels and closes an unresponsive agent within the abort grace", async () => {
			const connection = exhaustedAgent(1_000);
			const controller = new AbortController();
			try {
				const session = await connection.newSession(process.cwd());
				const pending = prompt(connection, session.sessionId, "Reply with exactly: PONG", controller.signal);
				await new Promise((resolve) => setTimeout(resolve, 1_100));
				const started = Date.now();
				controller.abort();
				const error = await pending.catch((cause: unknown) => cause);
				expect((error as AntigravityAcpError).code).toBe("aborted");
				await connection.process.exited;
				expect(Date.now() - started).toBeLessThan(3_500);
				expect(connection.process.alive).toBe(false);
			} finally { await connection.close(); }
		});
	});

	it("rejects invalid inactivity options before starting a child", () => {
		expect(() => new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent], promptIdleTimeoutMs: Infinity })).toThrow(RangeError);
	});

	it("hosts concurrent sessions on one process", async () => {
		const chunks: string[] = [];
		const bySession = new Map<string, string[]>();
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent], handlers: {
			onUpdate: ({ sessionId, update }) => {
				if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
				chunks.push(update.content.text);
				bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), update.content.text]);
			},
		} });
		const prompt = (sessionId: string, text: string) => connection.prompt({ sessionId, prompt: [{ type: "text", text }] });
		const counted = (marker: string, n: number) => Array.from({ length: n }, (_, i) => `${marker}${i + 1};`);
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			expect(a).not.toBe(b);

			const both = await Promise.all([prompt(a, "count 6 alpha"), prompt(b, "count 6 beta")]);
			expect(both.map((response) => response.stopReason)).toEqual(["end_turn", "end_turn"]);
			expect(bySession.get(a)).toEqual(counted("alpha", 6));
			expect(bySession.get(b)).toEqual(counted("beta", 6));
			expect(chunks.indexOf("beta1;")).toBeLessThan(chunks.indexOf("alpha6;"));

			bySession.clear();
			const hung = prompt(a, "hang");
			const counting = prompt(b, "count 6 beta");
			await new Promise((resolve) => setTimeout(resolve, 50));
			await connection.cancel(a);
			expect((await hung).stopReason).toBe("cancelled");
			expect((await counting).stopReason).toBe("end_turn");
			expect(bySession.get(b)).toEqual(counted("beta", 6));
			expect(bySession.has(a)).toBe(false);
		} finally {
			await connection.close();
		}
	});

	it("fails every session when the shared process crashes", async () => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent] });
		const prompt = (sessionId: string, text: string) => connection.prompt({ sessionId, prompt: [{ type: "text", text }] });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const hung = expect(prompt(a, "hang")).rejects.toThrow(/closed|exited/);
			await expect(prompt(b, "crash process")).rejects.toThrow(/closed|exited/);
			await hung;
			await connection.process.exited;
			expect(connection.process.alive).toBe(false);
		} finally {
			await connection.close();
		}
	});

	it("uses the official SDK against a real child process", async () => {
		const updates: string[] = [];
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			handlers: {
				onUpdate: (notification) => {
					updates.push(notification.update.sessionUpdate);
				},
			},
		});
		try {
			const initialize = await connection.initialize();
			expect(initialize.agentInfo?.name).toBe("fake-gemini");
			await connection.authenticate({ methodId: "api", _meta: { "api-key": "secret" } });
			const session = await connection.newSession(process.cwd());
			expect(session.models?.availableModels).toHaveLength(2);
			await connection.setModel(session.sessionId, "gemini-test");
			const response = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hello" }],
			});
			expect(response.stopReason).toBe("end_turn");
			expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});
});

describe("session-scoped faults", () => {
	const open = (options: Partial<ConstructorParameters<typeof AntigravityAcpConnection>[0]> = {}) => {
		const chunks = new Map<string, string[]>();
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent], handlers: {
			onUpdate: ({ sessionId, update }) => {
				if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") return;
				chunks.set(sessionId, [...(chunks.get(sessionId) ?? []), update.content.text]);
			},
		}, ...options });
		const prompt = (sessionId: string, text: string, signal?: AbortSignal) =>
			connection.prompt({ sessionId, prompt: [{ type: "text", text }] }, signal);
		return { connection, chunks, prompt };
	};
	const counted = (marker: string, n: number) => Array.from({ length: n }, (_, i) => `${marker}${i + 1};`);

	it("abandons only the session whose abort is never acknowledged", async () => {
		const { connection, chunks, prompt } = open({ sessionScopedFaults: true, livenessTimeoutMs: 300 });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const controller = new AbortController();
			const started = Date.now();
			const stuck = prompt(a, "ignore cancel", controller.signal).catch((error: unknown) => error);
			const counting = prompt(b, "count 60 beta");
			controller.abort();
			expect(await stuck).toMatchObject({ code: "aborted" });
			expect(Date.now() - started).toBeLessThan(2_500);
			expect(connection.process.alive).toBe(true);
			expect((await counting).stopReason).toBe("end_turn");
			expect(chunks.get(b)).toEqual(counted("beta", 60));
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(connection.process.alive).toBe(true);
			expect(connection.isSessionLost(a)).toBe(true);
			await expect(prompt(a, "hello")).rejects.toMatchObject({ code: "session_lost" });
			await expect(connection.resumeSession(a, process.cwd())).rejects.toMatchObject({ code: "session_lost" });
			await expect(connection.loadSession(a, process.cwd())).rejects.toMatchObject({ code: "session_lost" });
			expect((await prompt(b, "hello")).stopReason).toBe("end_turn");
		} finally {
			await connection.close();
		}
	});

	it("abandons only the session whose watchdog expires", async () => {
		const { connection, chunks, prompt } = open({ sessionScopedFaults: true, promptIdleTimeoutMs: 300, livenessTimeoutMs: 300 });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const stuck = expect(prompt(a, "ignore cancel")).rejects.toThrow("no progress for 300ms");
			const counting = prompt(b, "count 20 beta");
			await stuck;
			expect((await counting).stopReason).toBe("end_turn");
			expect(chunks.get(b)).toEqual(counted("beta", 20));
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(connection.process.alive).toBe(true);
			await expect(prompt(a, "hello")).rejects.toMatchObject({ code: "session_lost" });
		} finally {
			await connection.close();
		}
	});

	it("keeps the process alive when a session request times out or is aborted", async () => {
		const connection = new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent, "session-timeout"], operationTimeoutMs: 100, sessionScopedFaults: true, livenessTimeoutMs: 300 });
		try {
			await expect(connection.newSession(process.cwd())).rejects.toThrow("session/new timed out after 100ms");
			const controller = new AbortController();
			const aborted = connection.newSession(process.cwd(), controller.signal).catch((error: unknown) => error);
			controller.abort();
			expect(await aborted).toMatchObject({ code: "aborted" });
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(connection.process.alive).toBe(true);
		} finally {
			await connection.close();
		}
	});

	it("rejects an already-aborted selector change without closing the process", async () => {
		const { connection, chunks, prompt } = open({ sessionScopedFaults: true, livenessTimeoutMs: 300 });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const counting = prompt(b, "count 20 beta");
			const aborted = AbortSignal.abort();
			await expect(connection.setModel(a, "gemini-test", aborted)).rejects.toMatchObject({ code: "aborted" });
			await expect(connection.setMode(a, "yolo", aborted)).rejects.toMatchObject({ code: "aborted" });
			expect((await counting).stopReason).toBe("end_turn");
			expect(chunks.get(b)).toEqual(counted("beta", 20));
			expect(connection.getSessionState(a).models?.currentModelId).toBe("auto");
			expect(connection.process.alive).toBe(true);
		} finally {
			await connection.close();
		}
	});

	it("closes the process when it stops answering after a session fault", async () => {
		const { connection, prompt } = open({ sessionScopedFaults: true, livenessTimeoutMs: 300 });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const pending = expect(prompt(b, "hang")).rejects.toThrow(/closed|exited/);
			const controller = new AbortController();
			const frozen = prompt(a, "freeze process", controller.signal).catch((error: unknown) => error);
			controller.abort();
			expect(await frozen).toMatchObject({ code: "aborted" });
			await pending;
			await connection.process.exited;
			expect(connection.process.alive).toBe(false);
		} finally {
			await connection.close();
		}
	});

	it("closes the process on an unacknowledged abort when the option is off", async () => {
		const { connection, prompt } = open();
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const controller = new AbortController();
			const stuck = prompt(a, "ignore cancel", controller.signal).catch((error: unknown) => error);
			controller.abort();
			expect(await stuck).toMatchObject({ code: "aborted" });
			await connection.process.exited;
			expect(connection.process.alive).toBe(false);
		} finally {
			await connection.close();
		}
	});

	it("rejects a 429 RESOURCE_EXHAUSTED stall with the quota error and abandons only that session", async () => {
		const { connection, chunks, prompt } = open({ sessionScopedFaults: true, livenessTimeoutMs: 300,
			args: [fakeAgent, "resource-exhausted"], env: { ...process.env, FAKE_RETRY_STEP_MS: "20" } });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const stalled = prompt(a, "Reply with exactly: PONG").catch((error: unknown) => error);
			const recovering = prompt(b, "retries 0");
			expect((await recovering).stopReason).toBe("end_turn");
			expect(chunks.get(b)).toEqual(["PONG"]);
			expect(await stalled).toMatchObject({ code: "quota" });
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(connection.process.alive).toBe(true);
			expect(connection.closed).toBe(false);
			expect(connection.isSessionLost(a)).toBe(true);
			expect(connection.isSessionLost(b)).toBe(false);
			await expect(prompt(a, "retries 0")).rejects.toMatchObject({ code: "session_lost" });
		} finally {
			await connection.close();
		}
	});

	// stderr is process-wide, so a 429 retry cannot be attributed while two turns run.
	it("does not blame a 429 stall on another session prompting at the same time", async () => {
		const { connection, prompt } = open({ sessionScopedFaults: true, livenessTimeoutMs: 300, promptIdleTimeoutMs: 800,
			args: [fakeAgent, "resource-exhausted"], env: { ...process.env, FAKE_RETRY_STEP_MS: "20" } });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			const quiet = prompt(b, "ignore cancel").catch((error: unknown) => error);
			const stalled = prompt(a, "Reply with exactly: PONG").catch((error: unknown) => error);
			expect(await quiet).toMatchObject({ code: "timeout", message: expect.stringContaining("no progress for 800ms") });
			expect(await stalled).toMatchObject({ code: "timeout" });
			expect(connection.process.alive).toBe(true);
		} finally {
			await connection.close();
		}
	});

	it("does not blame the 429 retries of an abandoned turn on the next session that prompts", async () => {
		const { connection, prompt } = open({ sessionScopedFaults: true, livenessTimeoutMs: 300, promptIdleTimeoutMs: 800,
			args: [fakeAgent, "resource-exhausted"], env: { ...process.env, FAKE_RETRY_STEP_MS: "20" } });
		try {
			const a = (await connection.newSession(process.cwd())).sessionId;
			const b = (await connection.newSession(process.cwd())).sessionId;
			expect(await prompt(a, "Reply with exactly: PONG").catch((error: unknown) => error)).toMatchObject({ code: "quota" });
			// agy keeps retrying the abandoned turn and ignores its cancel.
			expect(await prompt(b, "ignore cancel").catch((error: unknown) => error))
				.toMatchObject({ code: "timeout", message: expect.stringContaining("no progress for 800ms") });
			expect(connection.isSessionLost(b)).toBe(true);
			expect(connection.process.alive).toBe(true);
		} finally {
			await connection.close();
		}
	});
});
