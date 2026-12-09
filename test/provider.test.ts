import { normalizeContext, type ModelsPublication } from "@earendil-works/pi-ai";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { resolveConfigPath } from "../src/config.js";
import { FALLBACK_MODELS } from "../src/models.js";
import { createAntigravityProvider } from "../src/provider.js";
import { AntigravityRuntime } from "../src/runtime.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));
const model = FALLBACK_MODELS[0]!;

describe("provider catalog context window", () => {
	it.each([
		["antigravity-acp", undefined],
		["antigravity-acp-cli", process.execPath],
	])("publishes the profile override for %s", async (id, nativeCli) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-window-profile-"));
		vi.stubEnv("PI_CODING_AGENT_DIR", root);
		vi.stubEnv("AGY_ACP_CLI", nativeCli);
		const runtime = new AntigravityRuntime(() => { throw new Error("catalog test must not spawn ACP"); });
		try {
			const file = resolveConfigPath();
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, JSON.stringify({ contextWindow: 600_000 }));
			const discover = vi.spyOn(runtime, "discoverModels").mockResolvedValue([{ modelId: "gemini-new", name: "Gemini New" }]);
			const { provider } = createAntigravityProvider(runtime);
			const publish = vi.fn(async ({ update }: ModelsPublication) => {
				update?.();
				return true;
			});
			const signal = new AbortController().signal;
			const checkCatalog = () => {
				const models = provider.getModels();
				expect(models.length).toBeGreaterThan(0);
				for (const entry of models) expect(entry).toMatchObject({ provider: id, contextWindow: 600_000 });
			};

			checkCatalog();
			if (!nativeCli) {
				const cached = { ...model, id: "gemini-cached", contextWindow: 1_000_000 };
				await provider.refreshModels!({ allowNetwork: false, signal, stored: { models: [cached] }, publish });
				expect(discover).not.toHaveBeenCalled();
				expect(provider.getModels().map((entry) => entry.id)).toEqual(["gemini-cached"]);
				checkCatalog();
			}
			await provider.refreshModels!({ allowNetwork: true, signal, credential: { type: "api_key", key: "test-key" }, publish });
			expect(discover).toHaveBeenCalledWith(nativeCli ? undefined : "test-key", signal);
			expect(provider.getModels().map((entry) => entry.id)).toEqual(["gemini-new"]);
			checkCatalog();
			if (nativeCli) expect(publish.mock.lastCall?.[0]).not.toHaveProperty("persist");
			else expect(publish.mock.lastCall?.[0]).toHaveProperty("persist.models", provider.getModels());
		} finally {
			await runtime.close();
			vi.unstubAllEnvs();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("native Pi provider", () => {
	it("passes transcript instructions through to the ACP prompt", async () => {
		const prompts: Array<Parameters<AntigravityAcpConnection["prompt"]>[0]> = [];
		const runtime = new AntigravityRuntime((options) => {
			const connection = new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] });
			const prompt = connection.prompt.bind(connection);
			connection.prompt = (request, signal) => {
				prompts.push(request);
				return prompt(request, signal);
			};
			return connection;
		});
		try {
			const { provider } = createAntigravityProvider(runtime);
			const stream = provider.streamSimple(model, normalizeContext({
				systemPrompt: "Follow native transcript instructions",
				messages: [{ role: "user", content: "hello", timestamp: 1 }],
			}), { apiKey: "test-key" });
			const result = await stream.result();
			expect(result.stopReason).toBe("stop");
			expect(prompts[0]?.prompt[0]).toMatchObject({
				type: "resource",
				resource: { text: expect.stringContaining("Follow native transcript instructions") },
			});
		} finally {
			await runtime.close();
		}
	});

	it("routes tools added by a transcript delta through the MCP bridge", async () => {
		const runtime = new AntigravityRuntime(
			(options) => new AntigravityAcpConnection({ ...options, command: process.execPath, args: [fakeAgent] }),
		);
		try {
			const { provider } = createAntigravityProvider(runtime);
			const tools = [{ name: "echo", description: "Echo text", parameters: Type.Object({ text: Type.String() }) }];
			const context = normalizeContext({ messages: [
				{ role: "system", content: "Base instructions", timestamp: 0 },
				{ role: "system", content: "", toolsAdded: tools, timestamp: 1 },
				{ role: "user", content: "use bridge", timestamp: 2 },
			] });
			const first = await provider.streamSimple(model, context, { apiKey: "test-key" }).result();
			const call = first.content.find((block) => block.type === "toolCall");
			if (!call || call.type !== "toolCall") throw new Error("missing transcript tool call");
			expect(call).toMatchObject({ name: "echo", arguments: { text: "from gemini" } });
			const second = await provider.streamSimple(model, normalizeContext({ messages: [
				...context.messages,
				first,
				{ role: "toolResult", toolCallId: call.id, toolName: "echo", content: [{ type: "text", text: "native result" }], isError: false, timestamp: 3 },
			] }), { apiKey: "test-key" }).result();
			expect(second.content).toEqual([{ type: "text", text: "native result" }]);
		} finally {
			await runtime.close();
		}
	});
});
