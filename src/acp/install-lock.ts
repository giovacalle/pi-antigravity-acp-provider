import fs from "node:fs";
import path from "node:path";

/** Longest time an install may take, and how long a waiter waits for another installer. */
export const INSTALL_TIMEOUT_MS = 45 * 60_000;
const LOCK_POLL_MS = 250;
const LOCK_STALE_MS = INSTALL_TIMEOUT_MS + 5 * 60_000;

export interface InstallLockTiming {
	pollMs?: number;
}

export async function withInstallLock<T>(
	root: string,
	operation: () => Promise<T>,
	timing: InstallLockTiming = {},
): Promise<T> {
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = path.join(root, ".update-lock");
	const deadline = Date.now() + INSTALL_TIMEOUT_MS;
	for (;;) {
		try {
			fs.mkdirSync(lock, { mode: 0o700 });
			fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }), {
				mode: 0o600,
			});
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (isStaleLock(lock)) {
				fs.rmSync(lock, { recursive: true, force: true });
				continue;
			}
			if (Date.now() >= deadline) throw new Error("Timed out waiting for another ACP runtime update");
			await delay(timing.pollMs ?? LOCK_POLL_MS);
		}
	}
	try {
		return await operation();
	} finally {
		fs.rmSync(lock, { recursive: true, force: true });
	}
}

function isStaleLock(lock: string): boolean {
	try {
		const value = JSON.parse(fs.readFileSync(path.join(lock, "owner.json"), "utf8")) as {
			pid?: unknown;
			createdAt?: unknown;
		};
		if (typeof value.createdAt !== "number" || Date.now() - value.createdAt > LOCK_STALE_MS) return true;
		if (typeof value.pid !== "number") return true;
		try {
			process.kill(value.pid, 0);
			return false;
		} catch {
			return true;
		}
	} catch {
		try {
			return Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS;
		} catch {
			return true;
		}
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}
