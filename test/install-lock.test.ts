import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseProcStat, withInstallLock } from "../src/acp/install-lock.js";

const fast = { pollMs: 5 };
const directories: string[] = [];
const children: ChildProcess[] = [];
let bundle: string;

beforeAll(() => {
	// Lock owners in other processes run the real lock, bundled because they cannot load TypeScript.
	bundle = path.join(temporaryDirectory(), "install-lock.cjs");
	buildSync({
		entryPoints: [fileURLToPath(new URL("../src/acp/install-lock.ts", import.meta.url))],
		outfile: bundle,
		bundle: true,
		platform: "node",
		format: "cjs",
		target: "node22",
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const child of children.splice(0)) child.kill("SIGKILL");
});

afterAll(() => {
	for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-install-lock-"));
	directories.push(directory);
	return directory;
}

function batons(root: string): string[] {
	return fs.readdirSync(path.join(root, ".install-lock")).filter((name) => /^(free|held)-/.test(name));
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 12);
/** This host as lock owners record it: the host name, plus the pid namespace on Linux. */
const host = hash(os.hostname() + (process.platform === "linux" ? `\n${fs.readlinkSync("/proc/self/ns/pid")}` : ""));
const token = () => "0123456789abcdef".repeat(2);

/** Writes a lock whose only baton is held by the given owner record. */
function writeHeldLock(root: string, owner: { pid: number; host?: string; start?: string }): string {
	const name = `held-${token()}-${owner.pid}-${owner.host ?? host}-${owner.start ?? "x"}`;
	fs.mkdirSync(path.join(root, ".install-lock"), { recursive: true });
	fs.writeFileSync(path.join(root, ".install-lock", name), "");
	return name;
}

function startProcess(): ChildProcess {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
	children.push(child);
	return child;
}

async function exitedProcessId(): Promise<number> {
	const child = startProcess();
	const pid = child.pid!;
	child.kill("SIGKILL");
	await once(child, "exit");
	return pid;
}

async function kill(child: ChildProcess): Promise<void> {
	child.kill("SIGKILL");
	await once(child, "exit");
}

/** Runs Node inside its own pid namespace, where its pid is 2 like that of every other such sandbox. */
const sandboxWithHostProc = ["bwrap", "--unshare-pid", "--die-with-parent", "--bind", "/", "/", "--dev", "/dev"];
/** Sandboxes with their own /proc, with none, and with the host's /proc, which shows other processes than its pids. */
const sandbox = [...sandboxWithHostProc, "--proc", "/proc"];
const sandboxWithoutProc = [...sandboxWithHostProc, "--tmpfs", "/proc"];
const sandboxAvailable =
	process.platform === "linux" && spawnSync(sandbox[0]!, [...sandbox.slice(1), "true"]).status === 0;

/** Starts a process (optionally through a command prefix) that runs the bundled lock module. */
function startLockProcess(script: string, prefix: string[] = []): ChildProcess {
	const command = [...prefix, process.execPath, "-e", `const { withInstallLock } = require(${JSON.stringify(bundle)});${script}`];
	const child = spawn(command[0]!, command.slice(1), { stdio: ["ignore", "pipe", "inherit"] });
	children.push(child);
	return child;
}

/** Starts another process that takes the lock in root and holds it until killed; resolves with its baton name. */
async function startLockOwner(root: string, prefix: string[] = []): Promise<{ child: ChildProcess; baton: string }> {
	const child = startLockProcess(
		`setInterval(() => {}, 1000);
		withInstallLock(${JSON.stringify(root)}, () => { process.stdout.write("held\\n"); return new Promise(() => {}); }, { pollMs: 5 });`,
		prefix,
	);
	await new Promise<void>((resolve, reject) => {
		child.stdout!.on("data", (chunk: Buffer) => chunk.toString().includes("held") && resolve());
		child.on("exit", () => reject(new Error("lock owner exited")));
	});
	const [baton] = batons(root).filter((name) => name.startsWith("held-"));
	return { child, baton: baton! };
}

function track(promise: Promise<unknown>): { settled: () => boolean } {
	let settled = false;
	void promise.finally(() => {
		settled = true;
	});
	return { settled: () => settled };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function backdate(file: string): void {
	const hoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
	fs.utimesSync(file, hoursAgo, hoursAgo);
}

describe("runtime install lock", () => {
	it("holds the lock during the operation and leaves a single free baton after it", async () => {
		const root = path.join(temporaryDirectory(), "runtime");
		let during: string[] = [];

		await expect(
			withInstallLock(root, async () => {
				during = batons(root);
				return "installed";
			}),
		).resolves.toBe("installed");

		expect(during).toHaveLength(1);
		expect(during[0]).toMatch(/^held-/);
		expect(batons(root)).toEqual([expect.stringMatching(/^free-/)]);
		await expect(withInstallLock(root, async () => Promise.reject(new Error("download failed")))).rejects.toThrow(
			"download failed",
		);
		expect(batons(root)).toEqual([expect.stringMatching(/^free-/)]);
	});

	it("makes a second installer in the same process wait until the first one releases", async () => {
		const root = temporaryDirectory();
		let finishFirst!: () => void;
		const first = withInstallLock(root, () => new Promise<void>((resolve) => (finishFirst = resolve)), fast);
		await sleep(20);
		let secondEntered = false;
		const second = withInstallLock(root, async () => {
			secondEntered = true;
		}, fast);

		await sleep(100);
		expect(secondEntered).toBe(false);
		finishFirst();
		await Promise.all([first, second]);
		expect(secondEntered).toBe(true);
	});

	it.skipIf(process.platform !== "linux")(
		"makes an installer in another copy of the lock module in this process wait, even if that copy cannot read the process start time",
		async () => {
			const root = temporaryDirectory();
			let finishFirst!: () => void;
			const first = withInstallLock(root, () => new Promise<void>((resolve) => (finishFirst = resolve)), fast);
			await vi.waitFor(() => expect(batons(root)).toEqual([expect.stringMatching(/^held-/)]));
			const held = batons(root);
			// The other copy reads its own start time; here that read fails, so it differs from this copy's.
			const readFileSync = fs.readFileSync;
			vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
				if (file === `/proc/${process.pid}/stat`) throw new Error("unreadable");
				return (readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
			}) as typeof fs.readFileSync);
			const otherCopy = createRequire(import.meta.url)(bundle) as { withInstallLock: typeof withInstallLock };
			let secondEntered = false;
			const second = otherCopy.withInstallLock(root, async () => {
				secondEntered = true;
			}, fast);

			await sleep(100);
			expect(secondEntered).toBe(false);
			expect(batons(root)).toEqual(held);
			finishFirst();
			await Promise.all([first, second]);
			expect(secondEntered).toBe(true);
		},
	);

	it.skipIf(!sandboxAvailable).each([
		["its own /proc", sandbox],
		["no /proc", sandboxWithoutProc],
		["the host's /proc", sandboxWithHostProc],
	])("waits for a live owner in another pid namespace that has the same pid, in sandboxes with %s", async (_, prefix) => {
		const root = temporaryDirectory();
		const { baton } = await startLockOwner(root, prefix);
		const waiter = startLockProcess(
			`setInterval(() => {}, 1000);
			process.stdout.write("pid " + process.pid + "\\n");
			withInstallLock(${JSON.stringify(root)}, () => { process.stdout.write("entered\\n"); return new Promise(() => {}); }, { pollMs: 5 });`,
			prefix,
		);
		let output = "";
		waiter.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));
		await vi.waitFor(() => expect(output).toMatch(/^pid \d+\n/));
		// Both sandboxes give their installer the same pid, which is what makes them look like one process.
		expect(baton.split("-")[2]).toBe(/^pid (\d+)/.exec(output)![1]);

		await sleep(300);
		expect(output).not.toContain("entered");
		expect(waiter.exitCode).toBeNull();
		expect(batons(root)).toEqual([baton]);
	});

	it.skipIf(!sandboxAvailable)("waits, inside a pid namespace, for a live owner outside it", async () => {
		const root = temporaryDirectory();
		const { baton } = await startLockOwner(root);
		const waiter = startLockProcess(
			`setInterval(() => {}, 1000);
			withInstallLock(${JSON.stringify(root)}, () => { process.stdout.write("entered\\n"); return new Promise(() => {}); }, { pollMs: 5 });`,
			sandbox,
		);
		let output = "";
		waiter.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString()));

		await sleep(500);
		expect(output).not.toContain("entered");
		expect(waiter.exitCode).toBeNull();
		expect(batons(root)).toEqual([baton]);
	});

	it.skipIf(!sandboxAvailable)(
		"takes over an idle lock whose owner exited inside a sandbox that shows the host's /proc",
		async () => {
			const root = temporaryDirectory();
			// The owner's pid in its sandbox belongs to another, long-lived process in the /proc it reads.
			const { child, baton } = await startLockOwner(root, sandboxWithHostProc);
			await kill(child);
			backdate(path.join(root, ".install-lock", baton));

			await expect(
				withInstallLock(root, async () => "entered", { ...fast, heartbeatMs: 20, timeoutMs: 2_000 }),
			).resolves.toBe("entered");
		},
	);

	it("takes over a lock whose owner exited without releasing it", async () => {
		const root = temporaryDirectory();
		const { child } = await startLockOwner(root);
		await kill(child);

		await expect(withInstallLock(root, async () => batons(root), fast)).resolves.toEqual([
			expect.stringMatching(new RegExp(`^held-[0-9a-f]{32}-${process.pid}-`)),
		]);
	});

	it("waits for a live owner in another process and enters once it is gone", async () => {
		const root = temporaryDirectory();
		const { child, baton } = await startLockOwner(root);
		const waiting = track(withInstallLock(root, async () => undefined, fast));

		await sleep(300);
		expect(waiting.settled()).toBe(false);
		expect(batons(root)).toEqual([baton]);
		await kill(child);
		await vi.waitFor(() => expect(waiting.settled()).toBe(true));
	});

	it.skipIf(process.platform === "win32")(
		"takes over a lock whose process id now belongs to a process with another start time",
		async () => {
			const root = temporaryDirectory();
			const unrelated = startProcess();
			writeHeldLock(root, { pid: unrelated.pid!, start: "000000000000" });

			await expect(withInstallLock(root, async () => "entered", fast)).resolves.toBe("entered");
		},
	);

	it.skipIf(process.platform !== "linux")("takes over a lock whose owner is a zombie", async () => {
		const root = temporaryDirectory();
		// The shell's background child exits; the exec'd sleep never reaps it, so it stays a zombie.
		const parent = spawn("sh", ["-c", "sleep 0.01 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
		children.push(parent);
		const [line] = (await once(parent.stdout!, "data")) as [Buffer];
		const pid = Number(line.toString().trim());
		await vi.waitFor(() => expect(parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"))?.state).toBe("Z"));
		const startTime = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"))!.startTime;
		writeHeldLock(root, { pid, start: hash(startTime) });

		await expect(withInstallLock(root, async () => "entered", fast)).resolves.toBe("entered");
	});

	it.skipIf(process.platform !== "linux")(
		"judges a new owner that reuses the previous owner's process id by its own start time",
		async () => {
			const root = temporaryDirectory();
			const lock = path.join(root, ".install-lock");
			const reused = startProcess();
			const stat = `/proc/${reused.pid}/stat`;
			const realStart = parseProcStat(fs.readFileSync(stat, "utf8"))!.startTime;
			// The first owner is a process that had this id before; the next owner is the process that has it now.
			const readFileSync = fs.readFileSync;
			let probes = 0;
			vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
				file === stat && probes++ === 0
					? `${reused.pid} (node) S ${"0 ".repeat(18)}earlier 0 0`
					: (readFileSync as (...args: unknown[]) => unknown)(file, ...rest)) as typeof fs.readFileSync);
			const earlier = writeHeldLock(root, { pid: reused.pid!, start: hash("earlier") });
			const waiting = track(withInstallLock(root, async () => undefined, fast));
			await vi.waitFor(() => expect(probes).toBeGreaterThan(0));
			const current = `held-${"e".repeat(32)}-${reused.pid}-${host}-${hash(realStart)}`;
			fs.renameSync(path.join(lock, earlier), path.join(lock, current));

			await sleep(300);
			expect(waiting.settled()).toBe(false);
			expect(batons(root)).toEqual([current]);
			await kill(reused);
			await vi.waitFor(() => expect(waiting.settled()).toBe(true));
		},
	);

	it("keeps a lock from another host while it heartbeats and takes it over once idle", async () => {
		const root = temporaryDirectory();
		const baton = writeHeldLock(root, { pid: await exitedProcessId(), host: "ffffffffffff" });

		await expect(withInstallLock(root, async () => undefined, { ...fast, timeoutMs: 200 })).rejects.toThrow(
			"Timed out waiting for another ACP runtime update",
		);
		expect(batons(root)).toEqual([baton]);

		backdate(path.join(root, ".install-lock", baton));
		await expect(withInstallLock(root, async () => "entered", { ...fast, heartbeatMs: 20 })).resolves.toBe("entered");
	});

	it("does not take over an idle lock from another host before it has watched it for two heartbeats", async () => {
		const root = temporaryDirectory();
		const baton = writeHeldLock(root, { pid: await exitedProcessId(), host: "ffffffffffff" });
		backdate(path.join(root, ".install-lock", baton));

		await expect(
			withInstallLock(root, async () => undefined, { pollMs: 5, heartbeatMs: 1_000, timeoutMs: 300 }),
		).rejects.toThrow("Timed out");
		expect(batons(root)).toEqual([baton]);
	});

	it("never moves a lock that a live installer took after it was judged abandoned", async () => {
		const root = temporaryDirectory();
		const elsewhere = temporaryDirectory();
		const { child, baton: liveBaton } = await startLockOwner(elsewhere);
		const dead = writeHeldLock(root, { pid: await exitedProcessId() });
		const lock = path.join(root, ".install-lock");
		const utimes = fs.utimesSync;
		vi.spyOn(fs, "utimesSync").mockImplementation((file, ...times) => {
			// Another installer takes over the dead lock first, right before this one moves it.
			if (file === path.join(lock, dead)) fs.renameSync(path.join(lock, dead), path.join(lock, liveBaton));
			return utimes(file, ...times);
		});
		const waiting = track(withInstallLock(root, async () => undefined, fast));

		await sleep(300);
		expect(waiting.settled()).toBe(false);
		expect(batons(root)).toEqual([liveBaton]);
		await kill(child);
		await vi.waitFor(() => expect(waiting.settled()).toBe(true));
	});

	it("neither frees nor restores a lock it lost during the operation", async () => {
		const root = temporaryDirectory();
		const lock = path.join(root, ".install-lock");
		const other = `held-${"f".repeat(32)}-1-ffffffffffff-x`;

		await withInstallLock(root, async () => {
			const [mine] = batons(root);
			fs.renameSync(path.join(lock, mine!), path.join(lock, other));
		});
		await sleep(50);

		expect(batons(root)).toEqual([other]);
	});

	it("keeps its lock fresh while the operation runs", async () => {
		const root = temporaryDirectory();
		await withInstallLock(
			root,
			async () => {
				const file = path.join(root, ".install-lock", batons(root)[0]!);
				backdate(file);
				await sleep(100);
				expect(Date.now() - fs.statSync(file).mtimeMs).toBeLessThan(60_000);
			},
			{ heartbeatMs: 20 },
		);
	});

	it("frees its lock later when the release is briefly refused, without blocking this process meanwhile", async () => {
		const root = temporaryDirectory();
		const rename = fs.renameSync;
		let refusals = 0;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (String(to).includes(`${path.sep}free-`) && refusals++ === 0) {
				throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
			}
			return rename(from, to);
		});

		await withInstallLock(root, async () => undefined, fast);
		expect(batons(root)).toEqual([expect.stringMatching(/^held-/)]);
		const started = Date.now();
		await withInstallLock(root, async () => undefined, fast);
		expect(Date.now() - started).toBeLessThan(500);
		await sleep(1_200);
		expect(batons(root)).toEqual([expect.stringMatching(/^free-/)]);
	});

	it("reuses an existing lock directory instead of replacing it", async () => {
		const root = temporaryDirectory();
		const lock = path.join(root, ".install-lock");
		fs.mkdirSync(lock);
		const free = `free-${token()}`;
		fs.writeFileSync(path.join(lock, free), "");
		fs.writeFileSync(path.join(lock, "unrelated"), "");

		await withInstallLock(root, async () => undefined, fast);

		expect(fs.existsSync(path.join(lock, "unrelated"))).toBe(true);
		expect(batons(root)).toEqual([expect.stringMatching(/^free-/)]);
		expect(batons(root)).not.toEqual([free]);
	});

	it("fails instead of waiting when the lock directory cannot be created", async () => {
		const root = temporaryDirectory();
		vi.spyOn(fs, "renameSync").mockImplementation(() => {
			throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
		});

		await expect(withInstallLock(root, async () => undefined, fast)).rejects.toThrow("cross-device link");
	});

	it("retries creating the lock directory after a transient Windows sharing violation", async () => {
		const root = temporaryDirectory();
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { value: "win32" });
		const rename = fs.renameSync;
		let refusals = 0;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (refusals++ === 0) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
			return rename(from, to);
		});
		try {
			await expect(withInstallLock(root, async () => "entered", fast)).resolves.toBe("entered");
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("times out naming the lock directory when it holds no baton", async () => {
		const root = temporaryDirectory();
		fs.mkdirSync(path.join(root, ".install-lock"));

		await expect(withInstallLock(root, async () => undefined, { ...fast, timeoutMs: 100 })).rejects.toThrow(
			path.join(root, ".install-lock"),
		);
	});
});

describe("process status", () => {
	it("reads the state and start time from /proc/<pid>/stat even when the command name has spaces and parentheses", () => {
		const fields = Array.from({ length: 50 }, (_, index) => String(index + 3));
		fields[0] = "Z";
		fields[22 - 3] = "987654";
		expect(parseProcStat(`4242 (we ird) (name)) ${fields.join(" ")}`)).toEqual({ state: "Z", startTime: "987654" });
		expect(parseProcStat("garbage")).toBeUndefined();
	});
});
