import type { Tool } from "@earendil-works/pi-ai";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import net from "node:net";
import os from "node:os";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";

import { PI_BASH_MAX_TIMEOUT_SECONDS, PiMcpBridge, type PiToolInvocation } from "../src/mcp/bridge.js";

const tools: Tool[] = [
	{
		name: "echo",
		description: "Echo text",
		parameters: Type.Object({ text: Type.String() }),
	},
];

describe("PiMcpBridge", () => {
	it("authenticates, lists namespaced tools, and revalidates arguments", async () => {
		const onCall = vi.fn(async ({ arguments: args }) => ({
			content: [{ type: "text" as const, text: String(args.text) }],
		}));
		const bridge = new PiMcpBridge({ tools, onCall });
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools.map((tool) => tool.name)).toEqual(["pi_echo"]);
			const invalid = await client.callTool({ name: "pi_echo", arguments: { text: 7 } });
			expect(invalid.isError).toBe(true);
			const invalidText = (invalid.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(invalidText).toContain("pi_echo");
			expect(invalidText).toContain("/text:");
			expect(invalidText).toContain("Expected arguments: {text: string}");
			expect(onCall).not.toHaveBeenCalled();
			const valid = await client.callTool({ name: "pi_echo", arguments: { text: "hello" } });
			expect(valid.content).toEqual([{ type: "text", text: "hello" }]);
			expect(onCall).toHaveBeenCalledOnce();
			const unauthorized = await fetch(descriptor.url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: "{}",
			});
			expect(unauthorized.status).toBe(401);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("closes promptly even with an open HTTP keep-alive socket", async () => {
		const bridge = new PiMcpBridge({
			tools,
			onCall: async () => ({ content: [{ type: "text", text: "ok" }] }),
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const parsed = new URL(descriptor.url);
		const socket = net.createConnection({ host: parsed.hostname, port: Number(parsed.port) });
		try {
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			socket.write(`POST ${parsed.pathname} HTTP/1.1\r\nHost: ${parsed.host}\r\nConnection: keep-alive\r\nContent-Length: 2\r\n\r\n{}`);
			await new Promise<void>((resolve) => socket.once("data", () => resolve()));

			const started = Date.now();
			await Promise.race([
				bridge.close(),
				new Promise<never>((_, reject) => setTimeout(() => reject(new Error("bridge.close() hung on keep-alive socket")), 1_000)),
			]);
			expect(Date.now() - started).toBeLessThan(1_000);
		} finally {
			socket.destroy();
			await bridge.close();
		}
	});

	it("projects more than 64 tools without silent truncation", async () => {
		const manyTools: Tool[] = Array.from({ length: 96 }, (_, index) => ({
			name: `tool_${index}`,
			description: `Tool ${index}`,
			parameters: Type.Object({ value: Type.String() }),
		}));
		const onCall = vi.fn(async ({ name, arguments: args }) => ({
			content: [{ type: "text" as const, text: `${name}:${String(args.value)}` }],
		}));
		const bridge = new PiMcpBridge({ tools: manyTools, onCall });
		expect(bridge.omissions).toEqual([]);
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "many-tools-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const catalog = await client.listTools();
			expect(catalog.tools).toHaveLength(96);
			expect(catalog.tools.at(-1)?.name).toBe("pi_tool_95");
			const result = await client.callTool({ name: "pi_tool_95", arguments: { value: "ok" } });
			expect(result.content).toEqual([{ type: "text", text: "tool_95:ok" }]);
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	describe("bash timeout cap", () => {
		const bashTools: Tool[] = [{
			name: "bash",
			description: "Run a command",
			parameters: Type.Object({ command: Type.String(), timeout: Type.Optional(Type.Number()) }),
		}, {
			name: "wait",
			description: "Wait in milliseconds",
			parameters: Type.Object({ timeout: Type.Number() }),
		}];

		async function callBridge(isBuiltinTool: ((name: string) => boolean) | undefined, name: string, args: Record<string, unknown>) {
			const onCall = vi.fn(async (_invocation: PiToolInvocation) => ({ content: [{ type: "text" as const, text: "done" }] }));
			const bridge = new PiMcpBridge({ tools: bashTools, onCall, ...(isBuiltinTool ? { isBuiltinTool } : {}) });
			const descriptor = await bridge.start();
			if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
			const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
			const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
			const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
			try {
				await client.connect(transport as Parameters<typeof client.connect>[0]);
				const result = await client.callTool({ name, arguments: args });
				return { sent: onCall.mock.calls[0]![0].arguments, content: result.content as { type: string; text: string }[] };
			} finally {
				await client.close();
				await bridge.close();
			}
		}

		const builtin = (name: string) => name === "bash";

		it("caps a valid long timeout on Pi's built-in bash and says so", async () => {
			const capped = await callBridge(builtin, "pi_bash", { command: "make test", timeout: 900 });
			expect(capped.sent).toEqual({ command: "make test", timeout: 150 });
			expect(capped.content[0]!.text).toContain("timeout 900 s lowered to 150 s");
			expect(capped.content[1]).toEqual({ type: "text", text: "done" });

			const kept = await callBridge(builtin, "pi_bash", { command: "ls", timeout: 150 });
			expect(kept).toEqual({ sent: { command: "ls", timeout: 150 }, content: [{ type: "text", text: "done" }] });

			const other = await callBridge(() => true, "pi_wait", { timeout: 900 });
			expect(other).toEqual({ sent: { timeout: 900 }, content: [{ type: "text", text: "done" }] });
		});

		it("passes a timeout Pi's built-in bash rejects through unchanged", async () => {
			// Pi's bash accepts finite seconds above 0 up to 2147483.647 (setTimeout's limit).
			for (const timeout of [3_000_000, 2_147_484, 0, -5]) {
				const call = await callBridge(builtin, "pi_bash", { command: "printf ok", timeout });
				expect(call).toEqual({ sent: { command: "printf ok", timeout }, content: [{ type: "text", text: "done" }] });
			}
			const largestValid = await callBridge(builtin, "pi_bash", { command: "printf ok", timeout: 2_147_483.647 });
			expect(largestValid.sent).toEqual({ command: "printf ok", timeout: 150 });
		});

		it("leaves a bash that is not Pi's built-in uncapped", async () => {
			for (const isBuiltinTool of [undefined, () => false]) {
				const call = await callBridge(isBuiltinTool, "pi_bash", { command: "make test", timeout: 900 });
				expect(call).toEqual({ sent: { command: "make test", timeout: 900 }, content: [{ type: "text", text: "done" }] });
			}
		});

		it("defaults an omitted timeout on Pi's built-in bash to 150 s and notes only if it times out", async () => {
			const call = await callBridge(builtin, "pi_bash", { command: "make test" });
			expect(call).toEqual({ sent: { command: "make test", timeout: 150 }, content: [{ type: "text", text: "done" }] });

			const nonBuiltin = await callBridge(() => false, "pi_bash", { command: "make test" });
			expect(nonBuiltin).toEqual({ sent: { command: "make test" }, content: [{ type: "text", text: "done" }] });

			const onTimeout = vi.fn(async (_invocation: PiToolInvocation) => ({
				content: [{ type: "text" as const, text: "Command timed out after 150 seconds" }],
				isError: true,
			}));
			const bridge = new PiMcpBridge({ tools: bashTools, onCall: onTimeout, isBuiltinTool: builtin });
			const descriptor = await bridge.start();
			if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
			const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
			const client = new Client({ name: "timeout-note-test", version: "1" }, { capabilities: {} });
			const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
			try {
				await client.connect(transport as Parameters<typeof client.connect>[0]);
				const result = await client.callTool({ name: "pi_bash", arguments: { command: "sleep 300" } });
				expect(result.isError).toBe(true);
				const content = result.content as { type: string; text: string }[];
				expect(content[0]!.text).toContain("default bash timeout was capped at 150 s");
				expect(content[1]!.text).toContain("timed out");
			} finally {
				await client.close();
				await bridge.close();
			}
		});
	});

	it("reports actionable schema errors and builds a compact parameter summary for lazy tools", async () => {
		const complexTools: Tool[] = [
			{
				name: "edit",
				description: "Edit a file",
				parameters: Type.Object({
					path: Type.String(),
					edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
				}),
			},
			{
				name: "explore",
				description: "Explore codebase",
				parameters: Type.Object({
					task: Type.String(),
					path: Type.Optional(Type.String()),
				}),
			},
			{
				name: "fetch_content",
				description: "Fetch web content",
				parameters: Type.Object({
					url: Type.Optional(Type.String()),
					mode: Type.Optional(Type.Union([Type.Literal("readable"), Type.Literal("raw")])),
					prompt: Type.Optional(Type.String()),
				}),
			},
		];
		const onCall = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
		const bridge = new PiMcpBridge({ tools: complexTools, onCall });
		const summary = bridge.toolParameterSummary();
		expect(summary).toContain("- pi_edit: {path: string, edits: {oldText: string, newText: string}[]}");
		expect(summary).toContain("- pi_explore: {task: string, path?: string}");
		expect(summary).toContain('- pi_fetch_content: {url?: string, mode?: "readable"|"raw", prompt?: string}');
		const bounded = bridge.toolParameterSummary(300);
		expect(bounded).toContain("pi_edit");
		expect(bounded).not.toContain("pi_fetch_content");
		expect(bounded).toContain("more tool");
		expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(300);

		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "schema-err-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), { requestInit: { headers } });
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const invalid = await client.callTool({
				name: "pi_edit",
				arguments: { path: "a.rs", oldText: "x", newText: "y" },
			});
			expect(invalid.isError).toBe(true);
			const text = (invalid.content as { type: string; text: string }[])[0]?.text ?? "";
			expect(text).toContain("edits");
			expect(text).toContain("{path: string, edits: {oldText: string, newText: string}[]}");
			expect(onCall).not.toHaveBeenCalled();
		} finally {
			await client.close();
			await bridge.close();
		}
	});

	it("keeps a pending tool alive past the client timeout with increasing progress", async () => {
		let releaseCall!: () => void;
		const bridge = new PiMcpBridge({
			tools,
			progressKeepaliveMs: 25,
			onCall: () =>
				new Promise((resolve) => {
					releaseCall = () => resolve({ content: [{ type: "text", text: "finished" }] });
				}),
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "progress-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		const progressEvents: Array<{ progress: number; message?: string }> = [];
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const pending = client.callTool(
				{ name: "pi_echo", arguments: { text: "slow" } },
				undefined,
				{
					timeout: 500,
					maxTotalTimeout: 5_000,
					resetTimeoutOnProgress: true,
					onprogress: (progress) => {
						progressEvents.push({
							progress: progress.progress,
							...(progress.message !== undefined ? { message: progress.message } : {}),
						});
					},
				},
			);
			pending.catch(() => undefined);
			await vi.waitFor(() => expect(progressEvents.length).toBeGreaterThanOrEqual(3));
			// Without resetTimeoutOnProgress or keepalives, this exceeds timeout: 500.
			await new Promise((resolve) => setTimeout(resolve, 650));
			expect(progressEvents.every((entry, index) => index === 0 || entry.progress > progressEvents[index - 1]!.progress)).toBe(true);
			releaseCall();
			const result = await pending;
			expect(result.content).toEqual([{ type: "text", text: "finished" }]);
			const countAtCompletion = progressEvents.length;
			await new Promise((resolve) => setTimeout(resolve, 75));
			expect(progressEvents).toHaveLength(countAtCompletion);
		} finally {
			releaseCall?.();
			await client.close();
			await bridge.close();
		}
	});

	it("names the failing property without echoing argument values", async () => {
		const onCall = vi.fn();
		const bridge = new PiMcpBridge({
			tools: [{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) }],
			onCall,
		});
		const descriptor = await bridge.start();
		if (!descriptor || !("url" in descriptor)) throw new Error("bridge did not start");
		const headers = Object.fromEntries(descriptor.headers.map((header) => [header.name, header.value]));
		const client = new Client({ name: "bridge-test", version: "1" }, { capabilities: {} });
		const transport = new StreamableHTTPClientTransport(new URL(descriptor.url), {
			requestInit: { headers },
		});
		const errorText = async (args: Record<string, unknown>) => {
			const result = await client.callTool({ name: "pi_read", arguments: args });
			expect(result.isError).toBe(true);
			return (result.content as { text: string }[])[0]!.text;
		};
		try {
			await client.connect(transport as Parameters<typeof client.connect>[0]);
			const wrongType = await errorText({ path: 4242 });
			expect(wrongType).toContain("/path");
			expect(wrongType).not.toContain("4242");
			const missing = await errorText({});
			expect(missing).toContain("(/: must have required properties path)");
			expect(missing).toContain("path");
			expect(onCall).not.toHaveBeenCalled();
		} finally {
			await client.close();
			await bridge.close();
		}
	});
});

describe("Pi bash timeout bounds", () => {
	// The bridge copies Pi's largest accepted timeout; a Pi upgrade that lowers it must fail here.
	it("matches the largest timeout Pi's built-in bash accepts", async () => {
		const bash = createBashToolDefinition(os.tmpdir());
		const run = (timeout: number) => bash.execute("bounds", { command: "true", timeout }, undefined, undefined, undefined as never);
		await expect(run(PI_BASH_MAX_TIMEOUT_SECONDS)).resolves.toBeDefined();
		await expect(run(PI_BASH_MAX_TIMEOUT_SECONDS + 0.001)).rejects.toThrow(/Invalid timeout/u);
	});
});
