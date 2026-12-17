import type { AnyMessage } from "@agentclientprotocol/sdk/unstable";
import { describe, expect, it } from "vitest";

import { boundedNdjsonStream } from "../src/acp/bounded-stream.js";

const encoder = new TextEncoder();

describe("boundedNdjsonStream", () => {
	it("parses split and coalesced frames", async () => {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode('{"jsonrpc":"2.0","id":1,"res'));
				controller.enqueue(
					encoder.encode('ult":{}}\n{"jsonrpc":"2.0","method":"session/update","params":{}}\n'),
				);
				controller.close();
			},
		});
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toHaveLength(2);
		expect(values[0]).toMatchObject({ id: 1, result: {} });
	});

	it("ignores the exact Chromium browser reuse status line", async () => {
		const ignored: string[] = [];
		const input = bytes(
			'Opening in existing browser session.\r\n{"jsonrpc":"2.0","id":1,"result":{}}\n',
		);
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, {
			onCompatibilityNoise: (line) => ignored.push(line),
		});
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toEqual([{ jsonrpc: "2.0", id: 1, result: {} }]);
		expect(ignored).toEqual(["Opening in existing browser session."]);
	});

	it("rejects malformed JSON", async () => {
		const input = bytes("not-json\n");
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const reader = stream.readable.getReader();
		await expect(reader.read()).rejects.toThrow("malformed JSON");
	});

	it("does not ignore similar non-protocol output", async () => {
		const input = bytes("Opening in existing browser session. unexpected\n");
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const reader = stream.readable.getReader();
		await expect(reader.read()).rejects.toThrow("malformed JSON");
	});

	it("rejects an oversized partial frame", async () => {
		const input = bytes("x".repeat(1_025));
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, { maxFrameBytes: 1_024 });
		const reader = stream.readable.getReader();
		await expect(reader.read()).rejects.toThrow("exceeds 1024 bytes");
	});

	it("rejects an oversized trailing partial frame in the same chunk as a valid frame", async () => {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`{"jsonrpc":"2.0","id":1,"result":{}}\n${"x".repeat(1_025)}`));
			},
		});
		let protocolError: Error | undefined;
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, {
			maxFrameBytes: 1_024,
			onProtocolError: (error) => { protocolError = error; },
		});
		const reader = stream.readable.getReader();
		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
		await expect(reader.read()).rejects.toThrow("exceeds 1024 bytes");
		expect(protocolError?.message).toContain("exceeds 1024 bytes");
	});

	it("accepts a frame at maxFrameBytes and rejects a complete +1 byte frame in the same chunk", async () => {
		const maxFrameBytes = 1_024;
		const exactFrame = `{"jsonrpc":"2.0","id":1,"result":"${"a".repeat(988)}"}`;
		const oversizedFrame = `{"jsonrpc":"2.0","id":2,"result":"${"b".repeat(989)}"}`;
		expect(encoder.encode(exactFrame).byteLength).toBe(maxFrameBytes);
		expect(encoder.encode(oversizedFrame).byteLength).toBe(maxFrameBytes + 1);
		const input = bytes(`${exactFrame}\n${oversizedFrame}\n`);
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, { maxFrameBytes });
		const reader = stream.readable.getReader();
		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 1, result: "a".repeat(988) });
		await expect(reader.read()).rejects.toThrow(`exceeds ${maxFrameBytes} bytes`);
	});

	it("closes cleanly with closeOnProtocolError when a trailing partial frame exceeds maxFrameBytes", async () => {
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(`{"jsonrpc":"2.0","id":1,"result":{}}\n${"x".repeat(1_025)}`));
			},
		});
		let protocolError: Error | undefined;
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input, {
			maxFrameBytes: 1_024,
			closeOnProtocolError: true,
			onProtocolError: (error) => { protocolError = error; },
		});
		const reader = stream.readable.getReader();
		expect((await reader.read()).value).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
		expect(await reader.read()).toEqual({ done: true, value: undefined });
		expect(protocolError?.message).toContain("exceeds 1024 bytes");
	});

	it("drains large coalesced multi-frame chunks and preserves a trailing partial frame", async () => {
		const count = 200;
		const batch = Array.from({ length: count }, (_, index) =>
			JSON.stringify({ jsonrpc: "2.0", id: index + 1, result: {} }),
		).join("\n") + '\n{"jsonrpc":"2.0","id":201,';
		const input = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(encoder.encode(batch));
				controller.enqueue(encoder.encode('"result":{"tail":true}}\n'));
				controller.close();
			},
		});
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toHaveLength(count + 1);
		expect(values[0]).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
		expect(values.at(-1)).toEqual({ jsonrpc: "2.0", id: 201, result: { tail: true } });
	});

	it("delivers a trailing EOF frame without a newline after draining multiple frames in one chunk", async () => {
		const input = bytes(
			'{"jsonrpc":"2.0","id":1,"result":{}}\n' +
			'{"jsonrpc":"2.0","id":2,"result":{}}\n' +
			'{"jsonrpc":"2.0","id":3,"result":{"eof":true}}',
		);
		const stream = boundedNdjsonStream(new WritableStream<Uint8Array>(), input);
		const values: AnyMessage[] = [];
		for await (const value of stream.readable) values.push(value);
		expect(values).toEqual([
			{ jsonrpc: "2.0", id: 1, result: {} },
			{ jsonrpc: "2.0", id: 2, result: {} },
			{ jsonrpc: "2.0", id: 3, result: { eof: true } },
		]);
	});

	it("writes one NDJSON frame", async () => {
		const chunks: Uint8Array[] = [];
		const output = new WritableStream<Uint8Array>({ write: (chunk) => void chunks.push(chunk) });
		const stream = boundedNdjsonStream(output, bytes(""));
		const writer = stream.writable.getWriter();
		await writer.write({ jsonrpc: "2.0", id: 1, method: "initialize" });
		writer.releaseLock();
		expect(new TextDecoder().decode(chunks[0])).toBe('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
	});
});

function bytes(text: string): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			if (text) controller.enqueue(encoder.encode(text));
			controller.close();
		},
	});
}
