import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readBundledRuntimeManifest, latestManifestRelease } from "../src/acp/runtime-manifest.js";
import {
	adoptLegacyCurrentRelease,
	ensureAntigravityAcpReady,
	isExpectedRuntimeIdentity,
	parseProcStatStartTime,
	repairRuntimeExecutablePermissions,
	validateRuntimeArchiveEntries,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";

const directories: string[] = [];
afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	for (const directory of directories.splice(0)) {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});

describe("external runtime ownership", () => {
	it("refuses explicit updates before any network request", async () => {
		const binary = path.join(temporaryDirectory(), "external-agent");
		fs.writeFileSync(binary, "external", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", binary);
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		await expect(updateAntigravityAcpRuntime()).rejects.toThrow("externally managed");
		expect(fetchMock).not.toHaveBeenCalled();
		expect(fs.readFileSync(binary, "utf8")).toBe("external");
	});
});

describe("managed runtime archive validation", () => {
	const asset = latestManifestRelease(readBundledRuntimeManifest()).platforms["linux-x86_64"]!;
	const entries = [
		{ type: "File" as const, path: asset.binaryName, compressionMethod: 8, uncompressedSize: asset.binaryBytes },
		{ type: "File" as const, path: asset.harnessName, compressionMethod: 8, uncompressedSize: asset.harnessBytes },
	];

	it("accepts only the signed executable and harness layout", () => {
		expect(() => validateRuntimeArchiveEntries(entries, asset)).not.toThrow();
	});

	it("rejects extra, traversing, or incorrectly sized members", () => {
		expect(() =>
			validateRuntimeArchiveEntries([...entries, { ...entries[0]!, path: "extra" }], asset),
		).toThrow("unexpected number");
		expect(() =>
			validateRuntimeArchiveEntries([{ ...entries[0]!, path: "../agy_acp_server.par" }, entries[1]!], asset),
		).toThrow("unexpected, unsafe");
		expect(() =>
			validateRuntimeArchiveEntries([{ ...entries[0]!, uncompressedSize: 1 }, entries[1]!], asset),
		).toThrow("unexpected, unsafe");
	});
});

describe("managed runtime process validation", () => {
	it("accepts Google's prefixed release version", () => {
		expect(
			isExpectedRuntimeIdentity(
				{
					protocolVersion: 1,
					agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.1.1" },
				},
				"1.1.1",
			),
		).toBe(true);
	});

	it("also accepts a bare semver but rejects other identities", () => {
		expect(
			isExpectedRuntimeIdentity(
				{ protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.1.1" } },
				"1.1.1",
			),
		).toBe(true);
		expect(
			isExpectedRuntimeIdentity(
				{ protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "agy_acp_server_1.1.2" } },
				"1.1.1",
			),
		).toBe(false);
		expect(
			isExpectedRuntimeIdentity(
				{ protocolVersion: 1, agentInfo: { name: "other-agent", version: "agy_acp_server_1.1.1" } },
				"1.1.1",
			),
		).toBe(false);
	});
});

describe("managed runtime migration", () => {
	it("adopts a legacy install only when its signed hash and file sizes match", () => {
		const root = temporaryDirectory();
		const current = path.join(root, "current");
		fs.mkdirSync(current);
		fs.writeFileSync(path.join(current, "agy_acp_server.par"), "server", { mode: 0o755 });
		fs.writeFileSync(path.join(current, "localharness_external"), "helper", { mode: 0o755 });
		fs.writeFileSync(
			path.join(current, "install-integrity.json"),
			JSON.stringify({ version: "1.1.1", platform: "linux-x86_64", archiveSha256: "a".repeat(64) }),
		);
		adoptLegacyCurrentRelease(root, {
			version: "1.1.1",
			platform: "linux-x86_64",
			archive: "https://dl.google.com/agy-extensions/releases/linux/test_1.1.1-linux.zip",
			archiveSha256: "a".repeat(64),
			archiveBytes: 20,
			binaryName: "agy_acp_server.par",
			binaryBytes: 6,
			harnessName: "localharness_external",
			harnessBytes: 6,
			args: ["--uid="],
		});
		expect(JSON.parse(fs.readFileSync(path.join(current, "install-integrity.json"), "utf8"))).toMatchObject({
			archiveBytes: 20,
			binaryBytes: 6,
			harnessBytes: 6,
			binaryName: "agy_acp_server.par",
		});
	});
});

describe("managed runtime executable permissions", () => {
	it("repairs the server and local harness after zip extraction", () => {
		const directory = temporaryDirectory();
		for (const name of ["agy_acp_server.par", "localharness_external"]) {
			fs.writeFileSync(path.join(directory, name), name, { mode: 0o644 });
		}

		expect(repairRuntimeExecutablePermissions(directory, "linux")).toEqual([
			"agy_acp_server.par",
			"localharness_external",
		]);
		for (const name of ["agy_acp_server.par", "localharness_external"]) {
			expect(fs.statSync(path.join(directory, name)).mode & 0o111).toBe(0o111);
		}
		expect(repairRuntimeExecutablePermissions(directory, "linux")).toEqual([]);
	});

	it("does not chmod payloads on Windows", () => {
		const directory = temporaryDirectory();
		const helper = path.join(directory, "localharness_external");
		fs.writeFileSync(helper, "helper", { mode: 0o644 });

		expect(repairRuntimeExecutablePermissions(directory, "win32")).toEqual([]);
		expect(fs.statSync(helper).mode & 0o111).toBe(0);
	});

	it("rejects a missing managed runtime payload", () => {
		const directory = temporaryDirectory();
		expect(() => repairRuntimeExecutablePermissions(directory, "linux")).toThrow(
			"Managed ACP runtime payload is missing: agy_acp_server.par",
		);
	});

	it("rejects a managed helper that is not a regular file", () => {
		const directory = temporaryDirectory();
		fs.writeFileSync(path.join(directory, "agy_acp_server.par"), "server", { mode: 0o755 });
		fs.mkdirSync(path.join(directory, "localharness_external"));
		expect(() => repairRuntimeExecutablePermissions(directory, "linux")).toThrow(
			"Managed ACP runtime payload is not a regular file",
		);
	});
});

describe("default auth profile", () => {
	it("seeds the Pi-owned profile and leaves GEMINI_HOME alone", async () => {
		const agentDir = temporaryDirectory();
		const sharedHome = temporaryDirectory();
		const sharedDirectory = path.join(sharedHome, "antigravity-acp");
		fs.mkdirSync(sharedDirectory);
		const sharedSettings = path.join(sharedDirectory, "settings.json");
		fs.writeFileSync(sharedSettings, '{"other-client":true}');
		const binary = path.join(temporaryDirectory(), "external-agent");
		fs.writeFileSync(binary, "external", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", binary);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("GEMINI_HOME", sharedHome);
		vi.stubEnv("GEMINI_API_KEY", "");
		await ensureAntigravityAcpReady();
		const settings = path.join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "settings.json");
		expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toMatchObject({ auth: { type: "oauth-personal" } });
		expect(fs.readFileSync(sharedSettings, "utf8")).toBe('{"other-client":true}');
	});

	it("records an API key in the scoped profile", async () => {
		const agentDir = temporaryDirectory();
		const binary = path.join(temporaryDirectory(), "external-agent");
		fs.writeFileSync(binary, "external", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", binary);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("GEMINI_API_KEY", "scoped-key");
		await ensureAntigravityAcpReady();
		const settings = path.join(agentDir, "antigravity-acp-provider", "gemini", "antigravity-acp", "settings.json");
		expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toMatchObject({ auth: { type: "gemini-api-key" } });
	});
});

describe("managed runtime readiness", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	let current: string;

	async function loadSetupWithManagedRuntime(): Promise<typeof import("../src/acp/setup.js")> {
		const home = temporaryDirectory();
		current = path.join(home, ".local", "opt", "agy-acp", "current");
		fs.mkdirSync(current, { recursive: true });
		for (const name of ["agy_acp_server.par", "localharness_external"]) {
			fs.writeFileSync(path.join(current, name), name, { mode: 0o755 });
		}
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("GEMINI_HOME", temporaryDirectory());
		vi.stubEnv("PI_CODING_AGENT_DIR", temporaryDirectory());
		vi.resetModules();
		return import("../src/acp/setup.js");
	}

	it("checks for updates at most once per interval when the network fails", async () => {
		const setup = await loadSetupWithManagedRuntime();
		const fetchMock = vi.fn().mockRejectedValue(new Error("offline"));
		vi.stubGlobal("fetch", fetchMock);
		await setup.ensureAntigravityAcpReady();
		// Let the first background check fail completely before checking again.
		await vi.waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(0));
		const firstCheckCalls = fetchMock.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fetchMock.mock.calls.length).toBe(firstCheckCalls);
		await setup.ensureAntigravityAcpReady();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(fetchMock.mock.calls.length).toBe(firstCheckCalls);
	});

	it("does not wait for the network once a managed runtime is installed", async () => {
		const setup = await loadSetupWithManagedRuntime();
		vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => undefined)));
		await expect(setup.ensureAntigravityAcpReady()).resolves.toBeUndefined();
	});

	it.skipIf(process.platform === "win32")(
		"repairs the harness execute bit on every readiness check without waiting for the network",
		async () => {
			const setup = await loadSetupWithManagedRuntime();
			vi.stubGlobal("fetch", vi.fn(() => new Promise<never>(() => undefined)));
			const harness = path.join(current, "localharness_external");
			await setup.ensureAntigravityAcpReady();
			fs.chmodSync(harness, 0o644);

			await expect(setup.ensureAntigravityAcpReady()).resolves.toBeUndefined();

			expect(fs.statSync(harness).mode & 0o777).toBe(0o755);
		},
	);
});

describe("stale install staging", () => {
	const children: ChildProcess[] = [];
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		vi.doUnmock("node:child_process");
		for (const child of children.splice(0)) child.kill("SIGKILL");
	});

	const hoursAgo = () => new Date(Date.now() - 2 * 60 * 60_000);

	async function loadSetupWithFailingDownload(
		home: string,
		archive: () => Promise<Response> = async () => new Response("unavailable", { status: 503 }),
	): Promise<typeof import("../src/acp/setup.js")> {
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.stubEnv("AGY_ACP_BIN", "");
		vi.stubEnv("PATH", temporaryDirectory());
		vi.stubEnv("GEMINI_HOME", temporaryDirectory());
		vi.stubEnv("PI_CODING_AGENT_DIR", temporaryDirectory());
		vi.resetModules();
		const setup = await import("../src/acp/setup.js");
		const release = latestManifestRelease(readBundledRuntimeManifest());
		const asset = release.platforms[setup.platformKey()]!;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (url.includes("agentclientprotocol/registry")) {
					return Response.json({
						version: release.version,
						distribution: { binary: { [setup.platformKey()]: { archive: asset.archive } } },
					});
				}
				if (url === asset.archive) return archive();
				throw new Error("offline");
			}),
		);
		return setup;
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

	async function importSetupAgain(): Promise<typeof import("../src/acp/setup.js")> {
		vi.resetModules();
		return import("../src/acp/setup.js");
	}

	function settle(promise: Promise<unknown>): Promise<unknown> {
		return promise.then(
			() => "resolved",
			(error: unknown) => String(error),
		);
	}

	function deferredResponse(): { promise: Promise<Response>; fail: () => void } {
		let fail!: () => void;
		const promise = new Promise<Response>((resolve) => {
			fail = () => resolve(new Response("unavailable", { status: 503 }));
		});
		return { promise, fail };
	}

	async function waitFor(condition: () => boolean): Promise<void> {
		for (let attempt = 0; !condition(); attempt++) {
			if (attempt > 100) throw new Error("condition not reached");
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	function stagingDirectories(versions: string): string[] {
		return fs.existsSync(versions) ? fs.readdirSync(versions).filter((entry) => entry.startsWith(".install-")) : [];
	}

	function backdate(directory: string): void {
		for (const entry of fs.readdirSync(directory)) fs.utimesSync(path.join(directory, entry), hoursAgo(), hoursAgo());
		fs.utimesSync(directory, hoursAgo(), hoursAgo());
	}

	async function startStuckInstall(home: string): Promise<{
		update: Promise<unknown>;
		lock: string;
		fail: () => void;
	}> {
		const root = path.join(home, ".local", "opt", "agy-acp");
		const download = deferredResponse();
		let archiveRequests = 0;
		const setup = await loadSetupWithFailingDownload(home, async () =>
			++archiveRequests === 1 ? download.promise : new Response("unavailable", { status: 503 }),
		);
		const update = settle(setup.updateAntigravityAcpRuntime());
		await waitFor(() => stagingDirectories(path.join(root, "versions")).length === 1);
		return { update, lock: path.join(root, ".update-lock"), fail: download.fail };
	}

	function writeOwner(directory: string, owner: Record<string, unknown>): string {
		fs.mkdirSync(directory, { recursive: true });
		const raw = JSON.stringify(owner);
		fs.writeFileSync(path.join(directory, "owner.json"), raw);
		return raw;
	}

	it("removes staging directories left by interrupted installs and nothing else", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const versions = path.join(root, "versions");
		writeOwner(path.join(versions, ".install-dead"), { pid: await exitedProcessId(), hostname: os.hostname() });
		fs.writeFileSync(path.join(versions, ".install-dead", "download.zip"), "partial");
		const legacy = path.join(versions, ".install-legacy");
		fs.mkdirSync(legacy);
		fs.writeFileSync(path.join(legacy, "download.zip"), "partial");
		const hoursAgo = new Date(Date.now() - 2 * 60 * 60_000);
		fs.utimesSync(path.join(legacy, "download.zip"), hoursAgo, hoursAgo);
		fs.utimesSync(legacy, hoursAgo, hoursAgo);
		fs.mkdirSync(path.join(versions, ".install-unidentified-recent"));
		const foreignIdle = path.join(versions, ".install-foreign-idle");
		writeOwner(foreignIdle, { pid: 1, hostname: "another-host" });
		backdate(foreignIdle);
		writeOwner(path.join(versions, ".install-foreign-active"), { pid: 1, hostname: "another-host" });
		writeOwner(path.join(versions, ".install-foreign-unknown-pid"), {
			pid: await exitedProcessId(),
			hostname: "another-host",
		});
		const foreignDownloading = path.join(versions, ".install-foreign-downloading");
		writeOwner(foreignDownloading, { pid: 1, hostname: "another-host" });
		fs.writeFileSync(path.join(foreignDownloading, "download.zip"), "partial");
		fs.utimesSync(foreignDownloading, hoursAgo, hoursAgo);
		fs.mkdirSync(path.join(versions, "keep-me"));
		fs.mkdirSync(path.join(root, "current"));
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(fs.readdirSync(versions).sort()).toEqual([
			".install-foreign-active",
			".install-foreign-downloading",
			".install-foreign-unknown-pid",
			".install-unidentified-recent",
			"keep-me",
		]);
		expect(fs.existsSync(path.join(root, "current"))).toBe(true);
		expect(fs.existsSync(path.join(root, ".update-lock"))).toBe(false);
	});

	it("keeps a lock with an expired creation time and its staging while the live owner keeps them active", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const versions = path.join(root, "versions");
		const owner = startProcess();
		const lockOwner = writeOwner(path.join(root, ".update-lock"), {
			pid: owner.pid,
			createdAt: Date.now() - 2 * 60 * 60_000,
		});
		const staging = path.join(versions, ".install-live");
		writeOwner(staging, { pid: owner.pid, hostname: os.hostname() });
		fs.writeFileSync(path.join(staging, "download.zip"), "partial");
		const setup = await loadSetupWithFailingDownload(home);

		const update = setup.updateAntigravityAcpRuntime().then(
			() => "resolved",
			(error: unknown) => error,
		);
		await new Promise((resolve) => setTimeout(resolve, 1_000));

		expect(fs.readFileSync(path.join(root, ".update-lock", "owner.json"), "utf8")).toBe(lockOwner);
		expect(fs.readFileSync(path.join(staging, "download.zip"), "utf8")).toBe("partial");

		owner.kill("SIGKILL");
		await once(owner, "exit");
		expect(String(await update)).toContain("HTTP 503");
		expect(fs.existsSync(staging)).toBe(false);
		expect(fs.existsSync(path.join(root, ".update-lock"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"reclaims a lock and staging whose process id now belongs to a different process",
		async () => {
			const home = temporaryDirectory();
			const root = path.join(home, ".local", "opt", "agy-acp");
			const versions = path.join(root, "versions");
			const reusedPid = { pid: process.pid, hostname: os.hostname(), startedAt: "Thu Jan  1 00:00:00 1970" };
			writeOwner(path.join(root, ".update-lock"), { ...reusedPid, createdAt: Date.now() });
			writeOwner(path.join(versions, ".install-reused"), reusedPid);
			const setup = await loadSetupWithFailingDownload(home);

			await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

			expect(fs.readdirSync(versions)).toEqual([]);
			expect(fs.existsSync(path.join(root, ".update-lock"))).toBe(false);
		},
	);

	it("keeps a lock from another host while it is active and reclaims it once idle", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const foreign = writeOwner(lock, { pid: 1, hostname: "another-host", createdAt: Date.now() });
		fs.utimesSync(lock, hoursAgo(), hoursAgo());
		const setup = await loadSetupWithFailingDownload(home);

		const update = settle(setup.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(foreign);

		backdate(lock);
		expect(await update).toContain("HTTP 503");
		expect(fs.existsSync(lock)).toBe(false);
	});

	it("reclaims an idle lock whose owner pid is alive but has no recorded start time", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const owner = writeOwner(lock, { pid: startProcess().pid, hostname: os.hostname() });
		const setup = await loadSetupWithFailingDownload(home);

		const update = settle(setup.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(owner);

		backdate(lock);
		expect(await update).toContain("HTTP 503");
		expect(fs.existsSync(lock)).toBe(false);
	});

	it("keeps an idle lock whose owner is verified alive even though the hostname changed", async () => {
		const home = temporaryDirectory();
		const first = await startStuckInstall(home);
		const owner = path.join(first.lock, "owner.json");
		const renamedHost = JSON.stringify({ ...JSON.parse(fs.readFileSync(owner, "utf8")), hostname: "renamed-host" });
		fs.writeFileSync(owner, renamedHost);
		backdate(first.lock);
		const second = await importSetupAgain();

		const secondUpdate = settle(second.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(fs.readFileSync(owner, "utf8")).toBe(renamedHost);

		writeOwner(first.lock, { pid: await exitedProcessId(), hostname: os.hostname() });
		expect(await secondUpdate).toContain("HTTP 503");
		first.fail();
		expect(await first.update).toContain("HTTP 503");
	});

	it("keeps an idle lock whose owner exists but cannot be signalled", async () => {
		const home = temporaryDirectory();
		const first = await startStuckInstall(home);
		const owner = fs.readFileSync(path.join(first.lock, "owner.json"), "utf8");
		backdate(first.lock);
		const kill = process.kill.bind(process);
		const killSpy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
			if (pid === process.pid && signal === 0) throw Object.assign(new Error("not permitted"), { code: "EPERM" });
			return kill(pid, signal);
		});
		const second = await importSetupAgain();

		const secondUpdate = settle(second.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(fs.readFileSync(path.join(first.lock, "owner.json"), "utf8")).toBe(owner);

		killSpy.mockRestore();
		first.fail();
		expect(await first.update).toContain("HTTP 503");
		expect(await secondUpdate).toContain("HTTP 503");
	});

	it("runs the lock heartbeat without keeping the process alive and stops it on release", async () => {
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
		const first = await startStuckInstall(temporaryDirectory());
		const heartbeats = setIntervalSpy.mock.calls.flatMap(([, interval], index) =>
			interval === 60_000 ? [setIntervalSpy.mock.results[index]!.value as NodeJS.Timeout] : [],
		);
		expect(heartbeats).toHaveLength(1);
		expect(heartbeats[0]!.hasRef()).toBe(false);

		first.fail();
		expect(await first.update).toContain("HTTP 503");

		expect(clearIntervalSpy).toHaveBeenCalledWith(heartbeats[0]);
	});

	it("keeps an active lock from another host whose pid is not running here", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const foreign = writeOwner(lock, { pid: await exitedProcessId(), hostname: "another-host" });
		const setup = await loadSetupWithFailingDownload(home);

		const update = settle(setup.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(foreign);

		backdate(lock);
		expect(await update).toContain("HTTP 503");
	});

	it("waits between lock attempts even when no lock exists to reclaim", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const rename = fs.renameSync;
		let refusedAttempts = 0;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (to === lock && refusedAttempts < 4) {
				refusedAttempts++;
				throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
			}
			rename(from, to);
		});
		const setup = await loadSetupWithFailingDownload(home);
		const started = Date.now();

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(refusedAttempts).toBe(4);
		expect(Date.now() - started).toBeGreaterThanOrEqual(900);
	});

	it("keeps its lock fresh while an install runs", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const download = deferredResponse();
		const setup = await loadSetupWithFailingDownload(home, () => download.promise);
		const update = settle(setup.updateAntigravityAcpRuntime());
		await waitFor(() => stagingDirectories(path.join(root, "versions")).length === 1);
		const owner = path.join(root, ".update-lock", "owner.json");
		fs.utimesSync(owner, hoursAgo(), hoursAgo());

		vi.advanceTimersByTime(5 * 60_000);

		expect(Date.now() - fs.statSync(owner).mtimeMs).toBeLessThan(60_000);
		download.fail();
		expect(await update).toContain("HTTP 503");
	});

	it("makes a second installer wait for the first installer's lock", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const lock = path.join(root, ".update-lock");
		const download = deferredResponse();
		let archiveRequests = 0;
		const first = await loadSetupWithFailingDownload(home, async () =>
			++archiveRequests === 1 ? download.promise : new Response("unavailable", { status: 503 }),
		);
		const firstUpdate = settle(first.updateAntigravityAcpRuntime());
		await waitFor(() => stagingDirectories(path.join(root, "versions")).length === 1);
		const firstOwner = fs.readFileSync(path.join(lock, "owner.json"), "utf8");
		const second = await importSetupAgain();

		const secondUpdate = settle(second.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));

		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(firstOwner);
		expect(archiveRequests).toBe(1);
		download.fail();
		expect(await firstUpdate).toContain("HTTP 503");
		expect(await secondUpdate).toContain("HTTP 503");
		expect(archiveRequests).toBe(2);
	});

	it("keeps a live installer's staging even when that installer no longer holds the lock", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const versions = path.join(root, "versions");
		const download = deferredResponse();
		let archiveRequests = 0;
		const first = await loadSetupWithFailingDownload(home, async () =>
			++archiveRequests === 1 ? download.promise : new Response("unavailable", { status: 503 }),
		);
		const firstUpdate = settle(first.updateAntigravityAcpRuntime());
		await waitFor(() => stagingDirectories(versions).length === 1);
		const [firstStaging] = stagingDirectories(versions);
		fs.renameSync(path.join(root, ".update-lock"), path.join(root, "lost-lock"));
		backdate(path.join(versions, firstStaging!));
		const second = await importSetupAgain();

		expect(await settle(second.updateAntigravityAcpRuntime())).toContain("HTTP 503");

		expect(stagingDirectories(versions)).toEqual([firstStaging]);
		download.fail();
		expect(await firstUpdate).toContain("HTTP 503");
	});

	it("keeps the lock when its owner record was replaced during the update", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const replacement = JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "someone-else" });
		const setup = await loadSetupWithFailingDownload(home, async () => {
			fs.writeFileSync(path.join(lock, "owner.json"), replacement);
			return new Response("unavailable", { status: 503 });
		});

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(replacement);
	});

	it("puts back a lock that a live installer took after it was judged abandoned", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const deadPid = await exitedProcessId();
		writeOwner(lock, { pid: deadPid, hostname: os.hostname() });
		const live = JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "newcomer" });
		const rename = fs.renameSync;
		let replaced = false;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (!replaced && from === lock) {
				replaced = true;
				fs.writeFileSync(path.join(lock, "owner.json"), live);
			}
			rename(from, to);
		});
		const setup = await loadSetupWithFailingDownload(home);

		const update = settle(setup.updateAntigravityAcpRuntime());
		await new Promise((resolve) => setTimeout(resolve, 1_000));
		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(live);

		writeOwner(lock, { pid: deadPid, hostname: os.hostname() });
		expect(await update).toContain("HTTP 503");
	});

	it("keeps a live installer's lock when it cannot be put back because a third installer took the lock path", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const lock = path.join(root, ".update-lock");
		const deadPid = await exitedProcessId();
		writeOwner(lock, { pid: deadPid, hostname: os.hostname() });
		const live = JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "newcomer" });
		const third = JSON.stringify({ pid: process.pid, hostname: os.hostname(), token: "third" });
		const rename = fs.renameSync;
		let movedAside = false;
		let restoreAttempted = false;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (!movedAside && from === lock) {
				movedAside = true;
				fs.writeFileSync(path.join(lock, "owner.json"), live);
			} else if (movedAside && !restoreAttempted && to === lock && String(from).includes(".reclaim-")) {
				restoreAttempted = true;
				writeOwner(lock, JSON.parse(third) as Record<string, unknown>);
			}
			rename(from, to);
		});
		const reclaimed = () => fs.readdirSync(root).filter((entry) => entry.startsWith(".update-lock.reclaim-"));
		const setup = await loadSetupWithFailingDownload(home);

		const update = settle(setup.updateAntigravityAcpRuntime());
		await waitFor(() => restoreAttempted);
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(fs.readFileSync(path.join(lock, "owner.json"), "utf8")).toBe(third);
		expect(reclaimed().map((entry) => fs.readFileSync(path.join(root, entry, "owner.json"), "utf8"))).toEqual([live]);

		writeOwner(lock, { pid: deadPid, hostname: os.hostname() });
		expect(await update).toContain("HTTP 503");
		expect(reclaimed()).toHaveLength(1);
	});

	it("retries an abandoned lock that is briefly busy instead of failing the install", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		writeOwner(lock, { pid: await exitedProcessId(), hostname: os.hostname() });
		const rename = fs.renameSync;
		let busy = true;
		vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
			if (busy && from === lock) {
				busy = false;
				throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
			}
			rename(from, to);
		});
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(busy).toBe(false);
		expect(fs.existsSync(lock)).toBe(false);
	});

	it("reaches the download when an abandoned lock it moved aside cannot be removed", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		writeOwner(path.join(root, ".update-lock"), { pid: await exitedProcessId(), hostname: os.hostname() });
		const rmSync = fs.rmSync;
		let busy = true;
		vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (busy && String(target).startsWith(path.join(root, ".update-lock.reclaim-"))) {
				busy = false;
				throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
			}
			rmSync(target, options);
		});
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(busy).toBe(false);
		expect(fs.readdirSync(root).filter((entry) => entry.startsWith(".update-lock"))).toEqual([]);
	});

	it("keeps its lock when its pending lock directory cannot be removed", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const rmSync = fs.rmSync;
		let busy = true;
		vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (busy && String(target).startsWith(path.join(root, ".update-lock.new-"))) {
				busy = false;
				throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
			}
			rmSync(target, options);
		});
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(busy).toBe(false);
		expect(fs.existsSync(path.join(root, ".update-lock"))).toBe(false);
	});

	it("sweeps temporary lock directories only once their installer is gone", async () => {
		const home = temporaryDirectory();
		const root = path.join(home, ".local", "opt", "agy-acp");
		const deadPid = await exitedProcessId();
		writeOwner(path.join(root, ".update-lock.new-dead"), { pid: deadPid, hostname: os.hostname() });
		writeOwner(path.join(root, ".update-lock.reclaim-dead"), { pid: deadPid, hostname: os.hostname() });
		const idle = path.join(root, ".update-lock.new-idle");
		fs.mkdirSync(idle);
		backdate(idle);
		writeOwner(path.join(root, ".update-lock.new-foreign-active"), { pid: 1, hostname: "another-host" });
		writeOwner(path.join(root, ".update-lock.reclaim-foreign-active"), { pid: 1, hostname: "another-host" });
		writeOwner(path.join(root, ".unrelated-dead"), { pid: deadPid, hostname: os.hostname() });
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(fs.readdirSync(root).filter((entry) => entry.startsWith(".u")).sort()).toEqual([
			".unrelated-dead",
			".update-lock.new-foreign-active",
			".update-lock.reclaim-foreign-active",
		]);
	});

	it("skips staging it cannot remove instead of failing the install", async () => {
		const home = temporaryDirectory();
		const versions = path.join(home, ".local", "opt", "agy-acp", "versions");
		const deadPid = await exitedProcessId();
		const busy = path.join(versions, ".install-busy");
		writeOwner(busy, { pid: deadPid, hostname: os.hostname() });
		writeOwner(path.join(versions, ".install-dead"), { pid: deadPid, hostname: os.hostname() });
		const rmSync = fs.rmSync;
		vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
			if (target === busy) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
			rmSync(target, options);
		});
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(stagingDirectories(versions)).toEqual([".install-busy"]);
	});

	it("reaches the download even when the staging directory cannot be listed", async () => {
		const home = temporaryDirectory();
		const versions = path.join(home, ".local", "opt", "agy-acp", "versions");
		fs.mkdirSync(versions, { recursive: true });
		const readdirSync = fs.readdirSync;
		vi.spyOn(fs, "readdirSync").mockImplementation(((target: fs.PathLike, options?: unknown) => {
			if (target === versions) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
			return readdirSync(target, options as BufferEncoding);
		}) as typeof fs.readdirSync);
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");
	});

	it("removes its staging when the owner record cannot be written", async () => {
		const home = temporaryDirectory();
		const versions = path.join(home, ".local", "opt", "agy-acp", "versions");
		const writeFileSync = fs.writeFileSync;
		vi.spyOn(fs, "writeFileSync").mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
			const target = String(args[0]);
			if (target.startsWith(path.join(versions, ".install-")) && target.endsWith("owner.json")) {
				throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
			}
			writeFileSync(...args);
		}) as typeof fs.writeFileSync);
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("disk full");

		expect(stagingDirectories(versions)).toEqual([]);
	});

	it("falls back to the idle age when the owner's start time cannot be read", async () => {
		vi.doMock("node:child_process", async (importOriginal) => ({
			...(await importOriginal<typeof import("node:child_process")>()),
			execFile: (...args: unknown[]) => (args.at(-1) as (error: Error) => void)(new Error("ps unavailable")),
		}));
		const readFileSync = fs.readFileSync;
		vi.spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
			if (String(file).startsWith("/proc/")) throw Object.assign(new Error("no procfs"), { code: "ENOENT" });
			return readFileSync(file, options as BufferEncoding);
		}) as typeof fs.readFileSync);
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		writeOwner(lock, { pid: process.pid, hostname: os.hostname(), startedAt: "recorded start" });
		backdate(lock);
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(fs.existsSync(lock)).toBe(false);
	});

	it("never exposes the lock without an owner record", async () => {
		const home = temporaryDirectory();
		const lock = path.join(home, ".local", "opt", "agy-acp", ".update-lock");
		const ownerless: string[] = [];
		const writeFileSync = fs.writeFileSync;
		vi.spyOn(fs, "writeFileSync").mockImplementation(((...args: Parameters<typeof fs.writeFileSync>) => {
			if (fs.existsSync(lock) && !fs.existsSync(path.join(lock, "owner.json"))) ownerless.push(String(args[0]));
			writeFileSync(...args);
		}) as typeof fs.writeFileSync);
		const setup = await loadSetupWithFailingDownload(home);

		await expect(setup.updateAntigravityAcpRuntime()).rejects.toThrow("HTTP 503");

		expect(ownerless).toEqual([]);
	});
});

describe("process start time", () => {
	it("reads the start time field from /proc/<pid>/stat even when the command name has spaces and parentheses", () => {
		const fields = Array.from({ length: 50 }, (_, index) => String(index + 3));
		fields[22 - 3] = "987654";
		expect(parseProcStatStartTime(`4242 (we ird) (name)) ${fields.join(" ")}`)).toBe("987654");
		expect(parseProcStatStartTime("garbage")).toBeUndefined();
	});
});

function temporaryDirectory(): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-setup-"));
	directories.push(directory);
	return directory;
}
