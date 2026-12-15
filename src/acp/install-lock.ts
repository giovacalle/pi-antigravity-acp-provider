import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

/**
 * Cross-process lock around managed runtime installs.
 *
 * The lock is the directory `.install-lock` holding exactly one baton file, whose name is the lock state:
 * `free-<token>`, or `held-<token>-<pid>-<host>-<start>` naming its owner. Every change of state renames the
 * baton from the exact name a process observed to a name nobody used before. Only one rename of a given name can
 * succeed, and a name never comes back once renamed away, so whoever judged a lock abandoned can only take over
 * that very lock, never one another installer took in the meantime. Nothing is ever deleted, moved aside or put
 * back, so a released lock cannot be reinstated.
 */

const execFileAsync = promisify(execFile);

/** Longest time an install may take, and how long a waiter waits for another installer. */
export const INSTALL_TIMEOUT_MS = 45 * 60_000;
/** An owner whose liveness cannot be verified keeps the lock as long as it heartbeats within this time. */
const LOCK_STALE_MS = INSTALL_TIMEOUT_MS + 5 * 60_000;
const LOCK_POLL_MS = 250;
const LOCK_HEARTBEAT_MS = 60_000;
const RELEASE_RETRY_MS = 1_000;
const PROBE_CACHE_MS = 5_000;
const FREE = /^free-[0-9a-f]{32}$/;
const HELD = /^held-([0-9a-f]{32})-(\d+)-([0-9a-f]{12})-([0-9a-f]{12}|x)$/;

export interface InstallLockTiming {
	pollMs?: number;
	heartbeatMs?: number;
	timeoutMs?: number;
}

interface Owner {
	token: string;
	pid: number;
	/** Hash of the host name, plus the pid namespace on Linux (see hostIdentity). */
	host: string;
	/** Hash of the process start time, or "x" when it cannot be read; tells a reused process id apart. */
	start: string;
}

interface ProcessStatus {
	zombie: boolean;
	startedAt: string | undefined;
}

type Liveness = "alive" | "dead" | "unknown";

/** Tokens of the locks this process holds; shared by every copy of this module loaded in the process. */
const activeTokens = ((globalThis as unknown as Record<symbol, Set<string> | undefined>)[
	Symbol.for("pi-antigravity-acp-provider.install-lock")
] ??= new Set<string>());

export async function withInstallLock<T>(
	root: string,
	operation: () => Promise<T>,
	timing: InstallLockTiming = {},
): Promise<T> {
	const heartbeatMs = timing.heartbeatMs ?? LOCK_HEARTBEAT_MS;
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = path.join(root, ".install-lock");
	const self = await ownIdentity();
	const baton = batonName(self);
	activeTokens.add(self.token);
	try {
		await acquire(lock, self, baton, timing.pollMs ?? LOCK_POLL_MS, heartbeatMs, timing.timeoutMs ?? INSTALL_TIMEOUT_MS);
	} catch (error) {
		activeTokens.delete(self.token);
		release(lock, baton);
		throw error;
	}
	const heartbeat = setInterval(() => touch(path.join(lock, baton)), heartbeatMs);
	heartbeat.unref();
	try {
		return await operation();
	} finally {
		clearInterval(heartbeat);
		activeTokens.delete(self.token);
		release(lock, baton);
	}
}

async function acquire(
	lock: string,
	self: Owner,
	baton: string,
	pollMs: number,
	heartbeatMs: number,
	timeoutMs: number,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	// Cached per lock owner, never per process id: a new owner may reuse the id of the owner probed before it.
	const probes = new Map<string, { at: number; status: Promise<ProcessStatus | undefined> }>();
	const probe = (owner: Owner) => {
		const cached = probes.get(owner.token);
		if (cached && Date.now() - cached.at < PROBE_CACHE_MS) return cached.status;
		const status = processStatus(owner.pid);
		probes.set(owner.token, { at: Date.now(), status });
		return status;
	};
	// An owner that cannot be verified must also stay idle while this waiter watches it for two heartbeats,
	// counted in polls so that time spent suspended does not count.
	let watched: { name: string; mtimeMs: number; polls: number } | undefined;
	const idleLongEnough = (name: string): boolean => {
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(path.join(lock, name)).mtimeMs;
		} catch {
			return false;
		}
		if (watched?.name === name && watched.mtimeMs === mtimeMs) watched.polls++;
		else watched = { name, mtimeMs, polls: 0 };
		return Date.now() - mtimeMs > LOCK_STALE_MS && watched.polls * pollMs >= 2 * heartbeatMs;
	};
	for (;;) {
		const names = readBatons(lock);
		if (names === undefined) {
			if (createLock(lock, baton)) return;
		} else if (names.length === 1) {
			// Other counts are transient (readdir may miss or repeat a baton being renamed): poll again.
			const name = names[0]!;
			if (name === baton) return;
			if (FREE.test(name) || (await isAbandoned(name, self, probe, idleLongEnough))) {
				if (moveBaton(lock, name, baton)) return;
			}
		}
		if (Date.now() >= deadline) {
			throw new Error(`Timed out waiting for another ACP runtime update (lock: ${lock})`);
		}
		await delay(pollMs);
	}
}

async function isAbandoned(
	name: string,
	self: Owner,
	probe: (owner: Owner) => Promise<ProcessStatus | undefined>,
	idleLongEnough: (name: string) => boolean,
): Promise<boolean> {
	const liveness = await ownerLiveness(parseHeld(name)!, self, probe);
	return liveness === "unknown" ? idleLongEnough(name) : liveness === "dead";
}

async function ownerLiveness(
	owner: Owner,
	self: Owner,
	probe: (owner: Owner) => Promise<ProcessStatus | undefined>,
): Promise<Liveness> {
	if (owner.pid === self.pid && owner.host === self.host) {
		// This process, or an earlier one with the same id: alive only while this process holds that lock. Tokens are
		// random, so a held token cannot belong to another process; the start time is not compared because each copy
		// of this module reads it on its own, and one copy's read may fail where another's succeeded.
		return activeTokens.has(owner.token) ? "alive" : "dead";
	}
	let liveness = await localProcessLiveness(owner, probe);
	// Process ids of another host or pid namespace cannot be probed here, and the host name of this machine can change:
	// a matching local process is alive, but a missing one only proves the owner is gone when the record is from this
	// host.
	if (liveness === "dead" && owner.host !== self.host) liveness = "unknown";
	return liveness;
}

async function localProcessLiveness(
	owner: Owner,
	probe: (owner: Owner) => Promise<ProcessStatus | undefined>,
): Promise<Liveness> {
	try {
		process.kill(owner.pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return "dead";
	}
	const status = await probe(owner);
	if (status?.zombie) return "dead";
	// Without both start times a live process id may have been reused by an unrelated process.
	if (owner.start === "x" || status?.startedAt === undefined) return "unknown";
	return hash(status.startedAt) === owner.start ? "alive" : "dead";
}

/** Undefined when the lock directory does not exist; otherwise the batons in it. */
function readBatons(lock: string): string[] | undefined {
	try {
		return fs.readdirSync(lock).filter((name) => FREE.test(name) || HELD.test(name));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Creates the lock directory already holding this installer's baton, so it never exists without a baton. */
function createLock(lock: string, baton: string): boolean {
	const pending = fs.mkdtempSync(`${lock}.new-`);
	try {
		fs.writeFileSync(path.join(pending, baton), "", { mode: 0o600 });
		// Renaming a directory onto a non-empty one fails on every platform, so only one creator wins.
		fs.renameSync(pending, lock);
		return true;
	} catch (error) {
		if (fs.existsSync(path.join(lock, baton))) return true;
		if (fs.existsSync(lock)) return false;
		const code = (error as NodeJS.ErrnoException).code ?? "";
		// Windows refuses the rename while a scanner briefly holds the new file open.
		if (process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code)) return false;
		throw error;
	} finally {
		try {
			fs.rmSync(pending, { recursive: true, force: true });
		} catch {
			// A leftover pending directory holds no baton and does not affect the lock.
		}
	}
}

/** Renames the observed baton to this installer's; succeeds for exactly one installer per observed name. */
function moveBaton(lock: string, from: string, to: string): boolean {
	const source = path.join(lock, from);
	const target = path.join(lock, to);
	try {
		// A rename keeps the old modification time; freshen it first so the new owner never looks idle.
		const now = new Date();
		fs.utimesSync(source, now, now);
		fs.renameSync(source, target);
		return true;
	} catch {
		// Only this installer ever creates its baton name, so its existence settles a rename that reported an error.
		return fs.existsSync(target);
	}
}

/** Frees the lock if this installer still holds it; never throws, so it cannot hide the operation's outcome. */
function release(lock: string, baton: string): void {
	const held = path.join(lock, baton);
	try {
		fs.renameSync(held, path.join(lock, `free-${newToken()}`));
		return;
	} catch {
		if (!fs.existsSync(held)) return;
	}
	// Briefly refused (e.g. a Windows sharing violation): keep trying so other processes are not blocked.
	setTimeout(() => release(lock, baton), RELEASE_RETRY_MS).unref();
}

function touch(file: string): void {
	const now = new Date();
	try {
		fs.utimesSync(file, now, now);
	} catch {
		// The baton is gone: this installer lost the lock, and release leaves it alone.
	}
}

function batonName(owner: Owner): string {
	return `held-${owner.token}-${owner.pid}-${owner.host}-${owner.start}`;
}

function parseHeld(name: string): Owner | undefined {
	const match = HELD.exec(name);
	return match ? { token: match[1]!, pid: Number(match[2]), host: match[3]!, start: match[4]! } : undefined;
}

let ownStart: Promise<string> | undefined;
let ownNamespace: string | undefined;

async function ownIdentity(): Promise<Owner> {
	ownStart ??= processStatus(process.pid).then((status) =>
		status?.startedAt === undefined ? "x" : hash(status.startedAt),
	);
	return { token: newToken(), pid: process.pid, host: hostIdentity(), start: await ownStart };
}

/**
 * The host name, plus the pid namespace on Linux: sandboxes on one machine share its name but number their processes
 * on their own, so two of them can give their installers the same pid.
 */
function hostIdentity(): string {
	if (process.platform !== "linux") return hash(os.hostname());
	if (ownNamespace === undefined) {
		try {
			// /proc/self is always the calling process, even in a sandbox that shows the host's /proc.
			ownNamespace = fs.readlinkSync("/proc/self/ns/pid");
		} catch {
			// Without /proc the namespace cannot be told apart from a sandbox's: count this process as a host of its
			// own, whose owners are then only ever taken over by the idle rule.
			ownNamespace = randomUUID();
		}
	}
	return hash(`${os.hostname()}\n${ownNamespace}`);
}

let procIsOwn: boolean | undefined;

/** Whether /proc numbers processes as this process sees them; not in a sandbox that has no /proc or the host's. */
function procShowsThisProcess(): boolean {
	if (procIsOwn === undefined) {
		try {
			procIsOwn = fs.readlinkSync("/proc/self") === String(process.pid);
		} catch {
			procIsOwn = false;
		}
	}
	return procIsOwn;
}

function newToken(): string {
	return randomUUID().replaceAll("-", "");
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/**
 * On Linux, from /proc (start time in clock ticks since boot, which wall-clock steps do not move). Elsewhere, from
 * `ps` in a fixed locale and time zone. Undefined when it cannot be read (always on Windows, and on Linux when /proc
 * does not show this process's pid namespace).
 */
async function processStatus(pid: number): Promise<ProcessStatus | undefined> {
	if (process.platform === "linux") {
		if (!procShowsThisProcess()) return undefined;
		try {
			const stat = parseProcStat(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
			return stat && { zombie: stat.state === "Z", startedAt: stat.startTime };
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") return undefined;
	try {
		const { stdout } = await execFileAsync("ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
			env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
			timeout: 5_000,
		});
		const [state, ...start] = stdout.trim().split(/\s+/);
		if (!state) return undefined;
		return { zombie: state.startsWith("Z"), startedAt: start.join(" ") || undefined };
	} catch {
		return undefined;
	}
}

/** Fields 3 (state) and 22 (starttime) of /proc/<pid>/stat, counted after the command name, which may contain ")". */
export function parseProcStat(stat: string): { state: string; startTime: string } | undefined {
	const commandEnd = stat.lastIndexOf(")");
	if (commandEnd < 0) return undefined;
	const fields = stat.slice(commandEnd + 1).trim().split(/\s+/);
	const [state, startTime] = [fields[0], fields[19]];
	return state && startTime ? { state, startTime } : undefined;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}
