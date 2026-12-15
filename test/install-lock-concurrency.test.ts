import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { describe, expect, it } from "vitest";

const WORKERS = 60;
const CONCURRENT_WORKERS = 8;
const ENTRIES_PER_WORKER = 5;

describe("cross-process runtime install lock", () => {
	// On Windows a process that kills itself exits with a code, not a signal, so a dying owner cannot be told apart.
	it.skipIf(process.platform === "win32")("lets only one installer at a time into the protected operation while owners die holding the lock", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-install-lock-"));
		try {
			// Independent processes run the real lock, bundled because they cannot load TypeScript.
			const bundle = path.join(dir, "install-lock.cjs");
			buildSync({
				entryPoints: [fileURLToPath(new URL("../src/acp/install-lock.ts", import.meta.url))],
				outfile: bundle,
				bundle: true,
				platform: "node",
				format: "cjs",
				target: "node22",
			});
			const root = path.join(dir, "runtime");
			const log = path.join(dir, "operations.log");
			// Each worker enters the lock several times and dies while holding it on its last entry, so the
			// remaining workers race to take over a lock whose owner is gone. Deletions are slowed down to widen
			// any window between judging a lock abandoned and removing it.
			const worker = `
				const fs = require("node:fs");
				const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
				const rmSync = fs.rmSync;
				fs.rmSync = function (...args) { pause(2); return rmSync.apply(this, args); };
				const { withInstallLock } = require(${JSON.stringify(bundle)});
				const [id, entries] = process.argv.slice(1);
				// The lock's poll timer does not keep a process alive; a Pi process stays alive on its own.
				setInterval(() => {}, 60_000);
				(async () => {
					for (let entry = 1; entry <= Number(entries); entry++) {
						await withInstallLock(${JSON.stringify(root)}, async () => {
							fs.appendFileSync(${JSON.stringify(log)}, "enter " + id + " " + entry + "\\n");
							await new Promise((resolve) => setTimeout(resolve, Math.floor(Math.random() * 5)));
							fs.appendFileSync(${JSON.stringify(log)}, "leave " + id + " " + entry + "\\n");
							if (entry === Number(entries)) {
								process.kill(process.pid, "SIGKILL");
								pause(60_000);
							}
						}, { pollMs: 5, timeoutMs: 30_000 });
					}
				})().catch((error) => { console.error(error); process.exit(1); });
			`;
			const runWorker = (id: number) =>
				new Promise<void>((resolve, reject) => {
					const child = spawn(process.execPath, ["-e", worker, String(id), String(ENTRIES_PER_WORKER)], {
						stdio: ["ignore", "ignore", "pipe"],
					});
					let stderr = "";
					child.stderr.on("data", (chunk) => {
						stderr += chunk;
					});
					child.on("error", reject);
					child.on("exit", (code, signal) =>
						signal === "SIGKILL" ? resolve() : reject(new Error(stderr || `Worker exited ${code ?? signal}`)),
					);
				});
			// A failing worker stops new ones from starting; every running worker is awaited before asserting.
			const failures: string[] = [];
			let next = 0;
			await Promise.all(
				Array.from({ length: CONCURRENT_WORKERS }, async () => {
					while (next < WORKERS) {
						await runWorker(next++).catch((error: unknown) => {
							failures.push(String(error));
							next = WORKERS;
						});
					}
				}),
			);

			const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trimEnd().split("\n") : [];
			const overlaps: string[] = [];
			let inside: string | undefined;
			for (const line of lines) {
				const [event, ...entry] = line.split(" ");
				if (event === "enter") {
					if (inside !== undefined) overlaps.push(`${entry.join(" ")} entered while ${inside} was inside`);
					inside = entry.join(" ");
				} else {
					inside = undefined;
				}
			}
			expect(overlaps).toEqual([]);
			expect(failures).toEqual([]);
			expect(lines).toHaveLength(WORKERS * ENTRIES_PER_WORKER * 2);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
