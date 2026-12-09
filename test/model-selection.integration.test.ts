import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContext, type ModelsPublication, type ModelsStoreEntry } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";

import { AntigravityAcpConnection, type AntigravityConnectionOptions } from "../src/acp/connection.js";
import { AcpSessionStore } from "../src/acp/session-store.js";
import { findSessionSelector, sessionModels } from "../src/acp/session-state.js";
import { projectModels, resolveAcpModelId } from "../src/models.js";
import { createAntigravityProvider } from "../src/provider.js";
import { AntigravityRuntime } from "../src/runtime.js";

const fixture = fileURLToPath(new URL("./fixtures/model-selection-agent.mjs", import.meta.url));
function connection(scenario: string, options: Partial<AntigravityConnectionOptions> = {}) {
	return new AntigravityAcpConnection({ cwd: process.cwd(), ...options, command: process.execPath, args: [fixture, scenario] });
}

/** The fixture's request log: what the provider put on the wire. */
function requestLog() {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-selection-wire-"));
	const file = path.join(directory, "requests.ndjson");
	return {
		env: { ...process.env, MODEL_SELECTION_AGENT_LOG_FILE: file },
		requests: () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [])
			.map((line) => JSON.parse(line) as { method: string; configId?: string; value?: string }),
		dispose: () => fs.rmSync(directory, { recursive: true, force: true }),
	};
}

// These tests use the actual ACP SDK/transport and runtime, not mocks of the
// selector methods. The child reports the model it really used in each reply.
describe("model selection integration", () => {
	it.each(["split", "thinking-alias", "thought-alias", "category-only"])("can select every discovered ID and restore it (%s)", async (scenario) => {
		const acp = connection(scenario);
		try {
			const session = await acp.newSession(process.cwd());
			for (const model of sessionModels(session)!.availableModels) {
				await acp.setModel(session.sessionId, model.modelId);
				expect(sessionModels(acp.getSessionState(session.sessionId))?.currentModelId).toBe(model.modelId);
			}
			await acp.setModel(session.sessionId, "gemini-b-low");
			await acp.setModel(session.sessionId, "gemini-b-medium");
			expect(sessionModels(await acp.resumeSession(session.sessionId, process.cwd()))?.currentModelId).toBe("gemini-b-medium");
			expect(sessionModels(await acp.loadSession(session.sessionId, process.cwd()))?.currentModelId).toBe("gemini-b-medium");
		} finally { await acp.close(); }
	});

	// ACP 1.5.2: the thought selector offers only the current model's levels, and
	// the draft session/set_model method is gone.
	it("selects a tier the current thought selector lacks first, through two confirmed selector writes", async () => {
		const log = requestLog();
		const acp = connection("per-model", { env: log.env });
		try {
			const session = await acp.newSession(process.cwd());
			expect(sessionModels(session)?.currentModelId).toBe("gemini-3.8-flash-high");
			await acp.setModel(session.sessionId, "gemini-4-neon-xhigh");
			expect(sessionModels(acp.getSessionState(session.sessionId))?.currentModelId).toBe("gemini-4-neon-xhigh");
			expect(log.requests().filter((request) => !["initialize", "session/new"].includes(request.method))).toEqual([
				{ method: "session/set_config_option", configId: "model", value: "gemini-4-neon" },
				{ method: "session/set_config_option", configId: "thinking_level", value: "xhigh" },
			]);
		} finally { await acp.close(); log.dispose(); }
	});

	it("discovers the thought selector after leaving a thought-less model, without the draft method", async () => {
		const log = requestLog();
		const acp = connection("thoughtless", { env: log.env });
		try {
			const session = await acp.newSession(process.cwd());
			expect(sessionModels(session)?.currentModelId).toBe("gemini-pro-orchestrator");
			expect(sessionModels(session)?.availableModels.map((model) => model.modelId)).toContain("gemini-4-neon-xhigh");
			await acp.setModel(session.sessionId, "gemini-4-neon-xhigh");
			expect(sessionModels(acp.getSessionState(session.sessionId))?.currentModelId).toBe("gemini-4-neon-xhigh");
			expect(log.requests().filter((request) => !["initialize", "session/new"].includes(request.method))).toEqual([
				{ method: "session/set_config_option", configId: "model", value: "gemini-4-neon" },
				{ method: "session/set_config_option", configId: "thinking_level", value: "xhigh" },
			]);
		} finally { await acp.close(); log.dispose(); }
	});

	it("selects every ID of a per-model list and restores the session without the draft method", async () => {
		const log = requestLog();
		const acp = connection("per-model", { env: log.env });
		try {
			const session = await acp.newSession(process.cwd());
			const discovered = sessionModels(session)!.availableModels;
			expect(discovered.map((model) => model.modelId)).toEqual([
				...["low", "medium", "high", "xhigh"].map((level) => `gemini-4-neon-${level}`),
				...["gemini-4-carbon", "gemini-3.8-flash"].flatMap((base) => ["low", "medium", "high"].map((level) => `${base}-${level}`)),
			]);
			for (const model of discovered) {
				await acp.setModel(session.sessionId, model.modelId);
				expect(sessionModels(acp.getSessionState(session.sessionId))?.currentModelId).toBe(model.modelId);
			}
			await acp.setModel(session.sessionId, "gemini-3.8-flash-high");
			expect(sessionModels(await acp.resumeSession(session.sessionId, process.cwd()))?.currentModelId).toBe("gemini-3.8-flash-high");
			expect(sessionModels(await acp.loadSession(session.sessionId, process.cwd()))?.currentModelId).toBe("gemini-3.8-flash-high");
			expect([...new Set(log.requests().map((request) => request.method))])
				.toEqual(["initialize", "session/new", "session/set_config_option", "session/resume", "session/load"]);
		} finally { await acp.close(); log.dispose(); }
	});

	it("prefers an exact native model ID to splitting a matching suffix", async () => {
		const acp = connection("native-id");
		try {
			const session = await acp.newSession(process.cwd());
			await acp.setModel(session.sessionId, "gemini-a-low");
			const state = acp.getSessionState(session.sessionId);
			expect(findSessionSelector(state, "model")?.currentValue).toBe("gemini-a-low");
			expect(findSessionSelector(state, "thought_level")?.currentValue).toBe("high");
		} finally { await acp.close(); }
	});

	it.each(["legacy", "ignored-base"])("falls back after a silently ignored selector update (%s)", async (scenario) => {
		const acp = connection(scenario);
		try {
			const session = await acp.newSession(process.cwd());
			await acp.setModel(session.sessionId, "gemini-b-low");
			expect(sessionModels(await acp.resumeSession(session.sessionId, process.cwd()))?.currentModelId).toBe("gemini-b-low");
		} finally { await acp.close(); }
	});

	it.each([
		["disappearing", "did not confirm the requested thought_level selection"],
		["reject-low", "did not confirm the requested thought_level selection"],
		["model-drift", "changed the model during thought_level selection"],
	])("does not claim success after a partial selection (%s)", async (scenario, message) => {
		const acp = connection(scenario);
		try {
			const session = await acp.newSession(process.cwd());
			await expect(acp.setModel(session.sessionId, "gemini-b-low")).rejects.toThrow(message);
		} finally { await acp.close(); }
	});

	it.each([
		["selector-auth", "auth"],
		["selector-protocol", "protocol"],
	])("does not treat a real selector error as a fallback opportunity (%s)", async (scenario, code) => {
		const acp = connection(scenario);
		try {
			const session = await acp.newSession(process.cwd());
			await expect(acp.setModel(session.sessionId, "gemini-b-low")).rejects.toMatchObject({
				code, message: expect.stringContaining("Selector update rejected"), cause: expect.any(Error),
			});
		} finally { await acp.close(); }
	});

	it.each([
		["legacy-auth", "auth", "Token expired"],
		["legacy-timeout", "timeout", "session/set_model timed out"],
	])("preserves classified failures from the legacy method (%s)", async (scenario, code, message) => {
		const acp = connection(scenario, { operationTimeoutMs: 200 });
		try {
			const session = await acp.newSession(process.cwd());
			const error = await acp.setModel(session.sessionId, "gemini-b-low").catch((cause: unknown) => cause);
			expect(error).toMatchObject({ code, message: expect.stringContaining(message) });
			if (code === "auth") expect(error).toHaveProperty("cause", expect.objectContaining({ code: -32000, message: "Token expired" }));
		} finally { await acp.close(); }
	});

	it("does not replace a legacy transport exit with a generic selection error", async () => {
		const acp = connection("legacy-exit");
		try {
			const session = await acp.newSession(process.cwd());
			const error = await acp.setModel(session.sessionId, "gemini-b-low").catch((cause: unknown) => cause);
			// EOF and the child exit event race; either original transport diagnostic
			// is useful, unlike the old blanket protocol-selection replacement.
			expect(error).toBeInstanceOf(Error);
			expect(error).not.toMatchObject({ code: "protocol" });
			expect((error as Error).message).toMatch(/ACP connection closed|process exited/u);
			expect(await acp.process.exited).toMatchObject({ code: 7 });
		} finally { await acp.close(); }
	});

	it("cancels an in-flight legacy selection without replacing the abort diagnostic", async () => {
		const acp = connection("legacy-timeout");
		const controller = new AbortController();
		try {
			const session = await acp.newSession(process.cwd());
			const pending = acp.setModel(session.sessionId, "gemini-b-low", controller.signal);
			const rejected = expect(pending).rejects.toMatchObject({ code: "aborted" });
			setTimeout(() => controller.abort(), 50);
			await rejected;
		} finally { controller.abort(); await acp.close(); }
	});

	it("publishes discovered reasoning models and applies effort changes on a warm provider session", async () => {
		const runtime = new AntigravityRuntime((options) => connection("split", options));
		const { provider } = createAntigravityProvider(runtime);
		try {
			let published = false;
			await provider.refreshModels!({ allowNetwork: true, signal: new AbortController().signal,
				credential: { type: "api_key", key: "test-key" }, publish: async ({ update }) => { update?.(); published = true; return true; } });
			expect(published).toBe(true);
			const model = provider.getModels().find((candidate) => candidate.id === "gemini-b")!;
			expect(model).toMatchObject({ reasoning: true, thinkingLevelMap: { low: "gemini-b-low", high: "gemini-b-high" } });
			const firstContext = { messages: [{ role: "user" as const, content: "first", timestamp: 1 }] };
			const first = await runtime.stream(model, firstContext, { sessionId: "warm-effort", reasoning: "low" }).stream.result();
			expect(first.content).toEqual([{ type: "text", text: "gemini-b/low" }]);
			const generation = (await runtime.snapshot()).processes[0]?.generation;
			const second = await runtime.stream(model, { messages: [...firstContext.messages, first,
				{ role: "user", content: "second", timestamp: 2 }] }, { sessionId: "warm-effort", reasoning: "high" }).stream.result();
			expect(second.content).toEqual([{ type: "text", text: "gemini-b/high" }]);
			expect((await runtime.snapshot()).processes[0]?.generation).toBe(generation);
		} finally { await runtime.close(); }
	});

	it("publishes each tier the server lists for a model, and none it does not", async () => {
		const runtime = new AntigravityRuntime((options) => connection("per-model", options));
		const { provider } = createAntigravityProvider(runtime);
		try {
			await provider.refreshModels!({ allowNetwork: true, signal: new AbortController().signal,
				credential: { type: "api_key", key: "test-key" }, publish: async ({ update }) => { update?.(); return true; } });
			const tiers = (id: string) => Object.entries(provider.getModels().find((model) => model.id === id)!.thinkingLevelMap ?? {})
				.filter(([, value]) => value).map(([level]) => level);
			expect(tiers("gemini-4-neon")).toEqual(["low", "medium", "high", "xhigh"]);
			expect(tiers("gemini-4-carbon")).toEqual(["low", "medium", "high"]);
			expect(tiers("gemini-3.8-flash")).toEqual(["low", "medium", "high"]);
		} finally { await runtime.close(); }
	});

	it("routes a stale Pi startup model by exact ID after discovery, never by its copied Flash map", async () => {
		const runtime = new AntigravityRuntime((options) => connection("new-gemini-4", options));
		const { provider } = createAntigravityProvider(runtime);
		const flash = provider.getModels().find((model) => model.id === "gemini-3.8-flash")!;
		const synthetic = { ...flash, id: "gemini-4-test" };
		try {
			expect(resolveAcpModelId(synthetic, "high")).toBe("gemini-4-test");
			const neon = provider.getModels().find((model) => model.id === "gemini-4-neon")!;
			expect(resolveAcpModelId(neon, "high")).toBe("gemini-4-neon-high");
			await provider.refreshModels!({ allowNetwork: true, signal: new AbortController().signal,
				credential: { type: "api_key", key: "test-key" },
				publish: async ({ update }) => { update?.(); return true; } });
			expect(provider.getModels().find((model) => model.id === synthetic.id)?.thinkingLevelMap?.high).toBe("gemini-4-test-high");
			const result = await provider.streamSimple!(synthetic, normalizeContext({ messages: [{ role: "user", content: "probe", timestamp: 1 }] }),
				{ sessionId: "stale-startup-model", reasoning: "high" }).result();
			expect(result.content).toEqual([{ type: "text", text: "gemini-4-test/high" }]);
			expect((await runtime.snapshot()).processes[0]?.modelId).toBe("gemini-4-test-high");
		} finally { await runtime.close(); }
	});

	it("discovers models with GEMINI_API_KEY when no stored credential exists, but refuses unauthenticated cached Google logins", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-env-key-discovery-"));
		const tokenFile = path.join(root, "antigravity-acp-provider", "gemini", "antigravity-acp", "acp_token.json");
		fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
		fs.writeFileSync(tokenFile, '{"refresh_token":"cached-google"}');
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		const previousApiKey = process.env.GEMINI_API_KEY;
		process.env.PI_CODING_AGENT_DIR = root;
		delete process.env.GEMINI_API_KEY;

		let spawns = 0;
		const runtime = new AntigravityRuntime((options) => {
			spawns += 1;
			return connection("split", options);
		});
		const { provider } = createAntigravityProvider(runtime);
		try {
			let published = 0;
			const publish = async ({ update }: ModelsPublication) => {
				update?.();
				published += 1;
				return true;
			};
			// Without a stored credential or GEMINI_API_KEY, a cached Google token must not trigger discovery.
			await provider.refreshModels!({ allowNetwork: true, signal: new AbortController().signal, publish });
			expect(spawns).toBe(0);
			expect(published).toBe(0);

			// With GEMINI_API_KEY set in the environment, discovery proceeds using API-key auth.
			process.env.GEMINI_API_KEY = "env-test-key";
			await provider.refreshModels!({ allowNetwork: true, signal: new AbortController().signal, publish });
			expect(spawns).toBe(1);
			expect(published).toBe(1);
			expect(provider.getModels().some((candidate) => candidate.id === "gemini-b")).toBe(true);
		} finally {
			await runtime.close();
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousApiKey === undefined) delete process.env.GEMINI_API_KEY;
			else process.env.GEMINI_API_KEY = previousApiKey;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("persists the discovered catalog and restores it during the next offline startup phase", async () => {
		const runtime = new AntigravityRuntime((options) => connection("split", options));
		const { provider } = createAntigravityProvider(runtime);
		const persisted: ModelsStoreEntry[] = [];
		const publish = async ({ persist, update }: ModelsPublication) => {
			if (persist) persisted.push(persist);
			update?.();
			return true;
		};
		try {
			await provider.refreshModels!({ allowNetwork: true, signal: new AbortController().signal,
				credential: { type: "api_key", key: "test-key" }, publish });
			expect(persisted).toHaveLength(1);
			const stored = persisted[0]!;
			expect(stored.checkedAt).toEqual(expect.any(Number));
			expect(stored.models.map((model) => model.id)).toEqual(provider.getModels().map((model) => model.id));
			expect(stored.models.some((model) => model.id === "gemini-b")).toBe(true);
		} finally { await runtime.close(); }

		// A fresh process starts from the offline fallback, which lacks gemini-b.
		const offline = new AntigravityRuntime(() => { throw new Error("offline restore must not spawn ACP"); });
		const restarted = createAntigravityProvider(offline).provider;
		try {
			expect(restarted.getModels().some((model) => model.id === "gemini-b")).toBe(false);
			await restarted.refreshModels!({ allowNetwork: false, signal: new AbortController().signal,
				stored: JSON.parse(JSON.stringify(persisted[0])), publish });
			expect(persisted).toHaveLength(1);
			expect(restarted.getModels().find((model) => model.id === "gemini-b"))
				.toMatchObject({ reasoning: true, thinkingLevelMap: { low: "gemini-b-low", high: "gemini-b-high" } });
		} finally { await offline.close(); }
	});

	it("keeps the offline fallback when nothing usable was persisted", async () => {
		const offline = new AntigravityRuntime(() => { throw new Error("offline restore must not spawn ACP"); });
		const { provider } = createAntigravityProvider(offline);
		const before = provider.getModels().map((model) => model.id);
		let published = 0;
		try {
			const foreign = { models: [{ id: "gpt-x", provider: "openai", api: "openai-completions" }] } as unknown as ModelsStoreEntry;
			for (const stored of [undefined, { models: [] }, foreign]) {
				await provider.refreshModels!({ allowNetwork: false, signal: new AbortController().signal, ...(stored ? { stored } : {}),
					publish: async () => { published += 1; return true; } });
			}
			expect(published).toBe(0);
			expect(provider.getModels().map((model) => model.id)).toEqual(before);
			expect(before).toContain("gemini-4-carbon");
		} finally { await offline.close(); }
	});

	it("discards both warm and saved bindings after a partial selection, then safely retries the original model", async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-selection-recovery-"));
		const store = new AcpSessionStore(path.join(directory, "sessions.json"));
		const connections: AntigravityAcpConnection[] = [];
		const runtime = new AntigravityRuntime((options) => {
			const acp = connection("reject-low", options);
			connections.push(acp);
			return acp;
		}, "default", store);
		const models = projectModels(["a", "b"].flatMap((base) => ["low", "medium", "high"].map((effort) => ({
			modelId: `gemini-${base}-${effort}`, name: `Gemini ${base.toUpperCase()} (${effort})`,
		}))));
		const modelA = models.find((model) => model.id === "gemini-a")!;
		const modelB = models.find((model) => model.id === "gemini-b")!;
		const context = { messages: [{ role: "user" as const, content: "first", timestamp: 1 }] };
		const options = { sessionId: "selection-recovery", reasoning: "high" as const };
		try {
			const first = await runtime.stream(modelA, context, options).stream.result();
			expect(first.content).toEqual([{ type: "text", text: "gemini-a/high" }]);
			expect(store.get(options.sessionId)).toBeDefined();
			const next = { messages: [...context.messages, first, { role: "user" as const, content: "next", timestamp: 2 }] };
			const failed = await runtime.stream(modelB, next, { ...options, reasoning: "low" }).stream.result();
			expect(failed.stopReason).toBe("error");
			expect((await runtime.snapshot()).bindings).toBe(0);
			expect(store.get(options.sessionId)).toBeUndefined();
			expect(connections[0]?.process.alive).toBe(false);
			const retry = await runtime.stream(modelA, next, options).stream.result();
			expect(retry.content).toEqual([{ type: "text", text: "gemini-a/high" }]);
			expect(connections).toHaveLength(2);
		} finally { await runtime.close(); fs.rmSync(directory, { recursive: true, force: true }); }
	});
});
