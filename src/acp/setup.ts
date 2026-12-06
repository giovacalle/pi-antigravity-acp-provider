import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { Open, type File as ZipFile } from "unzipper";

import { loadConfig, type RuntimeUpdateMode } from "../config.js";
import { resolveAntigravityAcpLaunch, type AntigravityLaunch } from "./antigravity.js";
import { fileBackedAcpEnvironment, providerAcpDirectory } from "./credential-storage.js";
import { AntigravityAcpConnection } from "./connection.js";
import { AntigravityAcpError } from "./errors.js";
import { runtimeSetupError } from "./setup-errors.js";
import {
	compareRuntimeVersions,
	latestManifestRelease,
	parseTrustedRuntimeManifest,
	readBundledRuntimeManifest,
	RUNTIME_MANIFEST_URL,
	type RuntimeRelease,
	type RuntimeReleaseAsset,
	type TrustedRuntimeManifest,
} from "./runtime-manifest.js";

const execFileAsync = promisify(execFile);
const REGISTRY_URL =
	"https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json";
const INSTALL_TIMEOUT_MS = 45 * 60_000;
const VALIDATION_TIMEOUT_MS = 90_000;
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
const LOCK_POLL_MS = 250;
const LOCK_STALE_MS = INSTALL_TIMEOUT_MS + 5 * 60_000;
const OWNER_FILE = "owner.json";
const LOCK_HEARTBEAT_MS = 60_000;
let inFlight: Promise<void> | undefined;
// Per-process memo: a failed or completed update check is not retried before the next interval.
let nextUpdateCheckAt = 0;
let backgroundUpdate: Promise<void> | undefined;

interface RegistryEntry {
	archive: string;
	cmd?: string;
	args?: string[];
}

interface OfficialRegistryRelease {
	version: string;
	entry: RegistryEntry;
}

export interface ResolvedRuntimeRelease extends RuntimeReleaseAsset {
	version: string;
	platform: string;
}

interface CachedManifest {
	checkedAt: number;
	manifest: TrustedRuntimeManifest;
}

interface CachedOfficialRelease {
	checkedAt: number;
	release: OfficialRegistryRelease;
}

interface RuntimeInstallRecord {
	version: string;
	platform: string;
	archive: string;
	archiveSha256: string;
	archiveBytes: number;
	binaryName: string;
	binaryBytes: number;
	harnessName: string;
	harnessBytes: number;
	installedAt: string;
}

export interface RuntimeSetupStatus {
	installed: boolean;
	launch?: AntigravityLaunch;
	installedVersion?: string;
	approvedVersion: string;
	updateAvailable: boolean;
	updateMode: RuntimeUpdateMode;
	platform: string;
	musl: boolean;
}

export interface RuntimeUpdateStatus {
	installedVersion?: string;
	latestVersion: string;
	approvedVersion: string;
	updateAvailable: boolean;
	/** The latest upstream release is unapproved; approvedVersion remains installable. */
	approvalPending: boolean;
	managed: boolean;
	launch?: AntigravityLaunch;
}

export function inspectRuntimeSetup(): RuntimeSetupStatus {
	let launch: AntigravityLaunch | undefined;
	try {
		launch = resolveAntigravityAcpLaunch();
	} catch {
		// Not installed.
	}
	const key = platformKey();
	const installedVersion = launch?.source === "managed" ? readInstallRecord(path.dirname(launch.command))?.version : undefined;
	const approvedVersion = latestManifestRelease(readCachedManifest()?.manifest ?? readBundledRuntimeManifest()).version;
	return {
		installed: launch !== undefined,
		...(launch ? { launch } : {}),
		...(installedVersion ? { installedVersion } : {}),
		approvedVersion,
		updateAvailable: installedVersion !== undefined && compareRuntimeVersions(installedVersion, approvedVersion) < 0,
		updateMode: loadConfig().runtimeUpdates,
		platform: key,
		musl: isMuslLinux(),
	};
}

export function ensureAntigravityAcpReady(onProgress?: (message: string) => void): Promise<void> {
	inFlight ??= ensureOnce(onProgress).finally(() => {
		inFlight = undefined;
	});
	return inFlight;
}

export async function checkAntigravityAcpUpdate(force = false): Promise<RuntimeUpdateStatus> {
	const key = platformKey();
	const { release, officialVersion } = await resolveLatestRelease(key, force);
	let launch: AntigravityLaunch | undefined;
	try {
		launch = resolveAntigravityAcpLaunch();
	} catch {
		// Missing runtimes are install candidates.
	}
	const installedVersion = launch?.source === "managed" ? readInstallRecord(path.dirname(launch.command))?.version : undefined;
	return {
		...(installedVersion ? { installedVersion } : {}),
		latestVersion: officialVersion,
		approvedVersion: release.version,
		updateAvailable: installedVersion === undefined || compareRuntimeVersions(installedVersion, release.version) < 0,
		approvalPending: compareRuntimeVersions(release.version, officialVersion) < 0,
		managed: launch === undefined || launch.source === "managed",
		...(launch ? { launch } : {}),
	};
}

export async function updateAntigravityAcpRuntime(
	onProgress?: (message: string) => void,
): Promise<{ version: string; changed: boolean; binary: string }> {
	configureDefaultAuth();
	const selected = inspectRuntimeSetup().launch;
	if (selected && selected.source !== "managed") {
		throw new AntigravityAcpError(
			"spawn",
			"The selected Antigravity ACP runtime is externally managed. Update it with its own installer; no managed runtime was installed.",
		);
	}
	const { release, officialVersion } = await resolveLatestRelease(platformKey(), true);
	if (compareRuntimeVersions(release.version, officialVersion) < 0) {
		onProgress?.(
			`Antigravity ACP ${officialVersion} is awaiting a signed runtime manifest; using approved release ${release.version}.`,
		);
	}
	onProgress?.(`Verified signed runtime manifest for Antigravity ACP ${release.version}.`);
	return installRuntime(release, onProgress);
}

async function ensureOnce(onProgress?: (message: string) => void): Promise<void> {
	configureDefaultAuth();
	let launch: AntigravityLaunch | undefined;
	try {
		launch = resolveAntigravityAcpLaunch();
	} catch {
		// Install the latest signed release below.
	}

	if (launch && launch.source !== "managed") return;
	if (launch) {
		// Local launch repair is cheap and runs on every check; only the network is skipped.
		repairRuntimeExecutablePermissions(path.dirname(launch.command));
		// A working runtime never waits for the network; updates land for later spawns.
		if (loadConfig().runtimeUpdates === "automatic") updateInBackground(launch);
		return;
	}

	const { release } = await resolveLatestRelease(platformKey(), false);
	await installRuntime(release, onProgress);
}

function updateInBackground(launch: AntigravityLaunch): void {
	if (backgroundUpdate || Date.now() < nextUpdateCheckAt) return;
	nextUpdateCheckAt = Date.now() + UPDATE_CHECK_INTERVAL_MS;
	backgroundUpdate = (async () => {
		const { release } = await resolveLatestRelease(platformKey(), false);
		const installedVersion = readInstallRecord(path.dirname(launch.command))?.version;
		if (installedVersion && compareRuntimeVersions(installedVersion, release.version) >= 0) return;
		await installRuntime(release);
	})()
		// Registry or manifest outages must not disable a working managed runtime.
		.catch(() => undefined)
		.finally(() => {
			backgroundUpdate = undefined;
		});
}

async function resolveLatestRelease(
	key: string,
	force: boolean,
): Promise<{ release: ResolvedRuntimeRelease; officialVersion: string }> {
	const [manifest, official] = await Promise.all([
		loadRuntimeManifest(force),
		fetchOfficialRelease(key, force),
	]);
	const approved = latestManifestRelease(manifest);
	const selected = selectApprovedRelease(manifest, official.version) ?? approved;
	const asset = selected.platforms[key];
	if (!asset) throw new Error(`No signed Antigravity ACP ${selected.version} build for ${key}`);
	if (selected.version === official.version && asset.archive !== official.entry.archive) {
		throw new Error("Signed runtime manifest differs from the official ACP registry archive");
	}
	return {
		release: { version: selected.version, platform: key, ...asset },
		officialVersion: official.version,
	};
}

export function selectApprovedRelease(
	manifest: TrustedRuntimeManifest,
	officialVersion: string,
): RuntimeRelease | undefined {
	return manifest.releases.find((release) => release.version === officialVersion);
}

async function loadRuntimeManifest(force: boolean): Promise<TrustedRuntimeManifest> {
	if (!force) {
		const cached = readCachedManifest();
		if (cached && Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) return cached.manifest;
	}
	try {
		const response = await fetch(RUNTIME_MANIFEST_URL, { signal: AbortSignal.timeout(15_000) });
		if (!response.ok) throw new Error(`Runtime manifest returned HTTP ${response.status}`);
		const manifest = parseTrustedRuntimeManifest(await readBoundedText(response, 256 * 1024));
		writeCachedManifest(manifest);
		return manifest;
	} catch {
		// The package always carries a signed bootstrap catalog. A forced check
		// still refreshes the official registry below, so a newer unapproved
		// release is reported rather than silently installed.
		return readCachedManifest()?.manifest ?? readBundledRuntimeManifest();
	}
}

async function fetchOfficialRelease(key: string, force: boolean): Promise<OfficialRegistryRelease> {
	if (!force) {
		const cached = readCachedOfficialRelease(key);
		if (cached && Date.now() - cached.checkedAt < UPDATE_CHECK_INTERVAL_MS) return cached.release;
	}
	try {
		const response = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(15_000) });
		if (!response.ok) throw new Error(`ACP registry returned HTTP ${response.status}`);
		const document = JSON.parse(await readBoundedText(response, 256 * 1024)) as {
			version?: unknown;
			distribution?: { binary?: Record<string, RegistryEntry> };
		};
		if (typeof document.version !== "string") throw new Error("ACP registry version is missing");
		compareRuntimeVersions(document.version, document.version);
		const entry = document.distribution?.binary?.[key];
		if (!entry?.archive) throw new Error(`ACP registry has no ${key} artifact`);
		const release = { version: document.version, entry };
		writeCachedOfficialRelease(key, release);
		return release;
	} catch (error) {
		if (!force) {
			const cached = readCachedOfficialRelease(key);
			if (cached) return cached.release;
		}
		throw error;
	}
}

async function installRuntime(
	release: ResolvedRuntimeRelease,
	onProgress?: (message: string) => void,
): Promise<{ version: string; changed: boolean; binary: string }> {
	try {
		if (isMuslLinux()) {
			throw new Error(
				"Google publishes a glibc Linux binary; Alpine/musl is not supported. Use a glibc container or AGY_ACP_BIN override.",
			);
		}
		onProgress?.(`Preparing Antigravity ACP ${release.version}…`);
		const root = runtimeRoot();
		return await withInstallLock(root, async () => {
			adoptLegacyCurrentRelease(root, release);
			const current = currentManagedRecord(root);
			if (
				current?.record.archiveSha256 === release.archiveSha256 &&
				isInstalledRelease(path.dirname(current.binary), release)
			) {
				return { version: current.record.version, changed: false, binary: current.binary };
			}
			if (current && compareRuntimeVersions(current.record.version, release.version) > 0) {
				return { version: current.record.version, changed: false, binary: current.binary };
			}

			const destination = path.join(root, "versions", release.archiveSha256);
			const binary = path.join(destination, release.binaryName);
			const destinationValid = isInstalledRelease(destination, release);
			const changed = current?.record.archiveSha256 !== release.archiveSha256 || !destinationValid;
			if (!destinationValid) await installRelease(destination, release, onProgress);
			pointCurrentAt(root, destination);
			onProgress?.(`Antigravity ACP ${release.version} is ready.`);
			return { version: release.version, changed, binary };
		});
	} catch (cause) {
		throw runtimeSetupError(cause, release);
	}
}

async function installRelease(
	destination: string,
	release: ResolvedRuntimeRelease,
	onProgress?: (message: string) => void,
): Promise<void> {
	const versions = path.dirname(destination);
	fs.mkdirSync(versions, { recursive: true, mode: 0o700 });
	// Remove staging left by installs that died mid-download; staging of a still-running installer is kept.
	await removeAbandoned(versions, (entry) => entry.startsWith(".install-"));
	const owner = JSON.stringify(await installerIdentity());
	const staging = fs.mkdtempSync(path.join(versions, ".install-"));
	const archive = path.join(staging, "download.zip");
	const runtime = path.join(staging, "runtime");
	try {
		fs.writeFileSync(path.join(staging, OWNER_FILE), owner, { mode: 0o600 });
		fs.mkdirSync(runtime, { mode: 0o700 });
		onProgress?.("Downloading the Antigravity ACP server (this is a large download)…");
		const archiveSha256 = await download(release, archive, onProgress);
		if (archiveSha256 !== release.archiveSha256) throw new Error("Antigravity ACP archive SHA-256 mismatch");
		onProgress?.("Extracting the verified Antigravity ACP runtime…");
		await extractRuntimeArchive(archive, runtime, release);
		fs.rmSync(archive, { force: true });
		if (process.platform !== "win32") {
			fs.chmodSync(path.join(runtime, release.binaryName), 0o755);
			fs.chmodSync(path.join(runtime, release.harnessName), 0o755);
		}
		if (process.platform === "darwin") {
			await Promise.all(
				[release.binaryName, release.harnessName].map((name) =>
					execFileAsync("xattr", ["-d", "com.apple.quarantine", path.join(runtime, name)]).catch(() => undefined),
				),
			);
		}
		onProgress?.("Starting the downloaded runtime for ACP validation…");
		await validateRuntime(runtime, release);
		const record: RuntimeInstallRecord = {
			version: release.version,
			platform: release.platform,
			archive: release.archive,
			archiveSha256: release.archiveSha256,
			archiveBytes: release.archiveBytes,
			binaryName: release.binaryName,
			binaryBytes: release.binaryBytes,
			harnessName: release.harnessName,
			harnessBytes: release.harnessBytes,
			installedAt: new Date().toISOString(),
		};
		fs.writeFileSync(path.join(runtime, "install-integrity.json"), `${JSON.stringify(record, null, 2)}\n`, {
			mode: 0o600,
		});
		try {
			fs.renameSync(runtime, destination);
		} catch (error) {
			if (!isInstalledRelease(destination, release)) throw error;
		}
	} finally {
		fs.rmSync(staging, { recursive: true, force: true });
	}
}

async function extractRuntimeArchive(
	archivePath: string,
	destination: string,
	release: ResolvedRuntimeRelease,
): Promise<void> {
	const archive = await Open.file(archivePath);
	validateRuntimeArchiveEntries(archive.files, release);
	const expected = new Map<string, number>([
		[release.binaryName, release.binaryBytes],
		[release.harnessName, release.harnessBytes],
	]);
	for (const entry of archive.files) {
		const size = expected.get(entry.path)!;
		await pipeline(entry.stream(), fs.createWriteStream(path.join(destination, entry.path), { flags: "wx", mode: 0o600 }));
		if (fs.statSync(path.join(destination, entry.path)).size !== size) {
			throw new Error(`ACP archive file was truncated: ${entry.path}`);
		}
	}
}

export function validateRuntimeArchiveEntries(
	entries: Array<Pick<ZipFile, "type" | "path" | "compressionMethod" | "uncompressedSize">>,
	release: RuntimeReleaseAsset,
): void {
	const expected = new Map<string, number>([
		[release.binaryName, release.binaryBytes],
		[release.harnessName, release.harnessBytes],
	]);
	if (entries.length !== expected.size) throw new Error("ACP archive contains an unexpected number of files");
	for (const entry of entries) {
		const size = expected.get(entry.path);
		if (
			size === undefined ||
			entry.type !== "File" ||
			entry.path.includes("/") ||
			entry.path.includes("\\") ||
			(entry.compressionMethod !== 0 && entry.compressionMethod !== 8) ||
			entry.uncompressedSize !== size
		) {
			throw new Error("ACP archive contains an unexpected, unsafe, or incorrectly sized file");
		}
		expected.delete(entry.path);
	}
	if (expected.size !== 0) throw new Error("ACP archive is missing a required runtime file");
}

export function isExpectedRuntimeIdentity(
	initialized: {
		protocolVersion: number;
		agentInfo?: { name: string; version: string } | null;
	},
	releaseVersion: string,
): boolean {
	// Google reports the release as "agy_acp_server_<semver>" even though the
	// registry and signed manifest use bare semver. Accept both representations,
	// but keep the agent name and complete version match strict.
	const reportedVersion = initialized.agentInfo?.version;
	return (
		initialized.protocolVersion === 1 &&
		initialized.agentInfo?.name === "antigravity-acp" &&
		(reportedVersion === releaseVersion || reportedVersion === `agy_acp_server_${releaseVersion}`)
	);
}

async function validateRuntime(directory: string, release: ResolvedRuntimeRelease): Promise<void> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-acp-validation-"));
	const env = fileBackedAcpEnvironment(home);
	delete env.GEMINI_API_KEY;
	let connection: AntigravityAcpConnection | undefined;
	try {
		connection = new AntigravityAcpConnection({
			cwd: directory,
			command: path.join(directory, release.binaryName),
			args: release.args,
			env,
			initializeTimeoutMs: VALIDATION_TIMEOUT_MS,
			operationTimeoutMs: VALIDATION_TIMEOUT_MS,
		});
		const initialized = await connection.initialize();
		if (!isExpectedRuntimeIdentity(initialized, release.version)) {
			throw new Error("Downloaded runtime did not identify as the expected Antigravity ACP release");
		}
	} finally {
		try {
			await connection?.close();
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	}
}

async function download(
	release: ResolvedRuntimeRelease,
	destination: string,
	onProgress?: (message: string) => void,
): Promise<string> {
	const response = await fetch(release.archive, { signal: AbortSignal.timeout(INSTALL_TIMEOUT_MS) });
	if (!response.ok || !response.body) throw new Error(`ACP server download returned HTTP ${response.status}`);
	const hash = createHash("sha256");
	let received = 0;
	let lastReported = 0;
	const progress = new TransformStream<Uint8Array, Uint8Array>({
		transform(chunk, controller) {
			received += chunk.byteLength;
			if (received > release.archiveBytes) throw new Error("ACP server download exceeded its signed size");
			hash.update(chunk);
			const percent = Math.floor((received / release.archiveBytes) * 100);
			if (percent >= lastReported + 10) {
				lastReported = percent;
				onProgress?.(`Downloading Antigravity ACP: ${percent}%`);
			}
			controller.enqueue(chunk);
		},
	});
	await pipeline(response.body.pipeThrough(progress), fs.createWriteStream(destination, { mode: 0o600 }));
	if (received !== release.archiveBytes) throw new Error("ACP server download size did not match its signed manifest");
	return hash.digest("hex");
}

function isInstalledRelease(directory: string, release: ResolvedRuntimeRelease): boolean {
	const record = readInstallRecord(directory);
	return (
		record?.version === release.version &&
		record.platform === release.platform &&
		record.archive === release.archive &&
		record.archiveSha256 === release.archiveSha256 &&
		record.archiveBytes === release.archiveBytes &&
		record.binaryName === release.binaryName &&
		record.binaryBytes === release.binaryBytes &&
		record.harnessName === release.harnessName &&
		record.harnessBytes === release.harnessBytes &&
		validRuntimeFile(path.join(directory, release.binaryName), release.binaryBytes) &&
		validRuntimeFile(path.join(directory, release.harnessName), release.harnessBytes)
	);
}

function readInstallRecord(directory: string): RuntimeInstallRecord | undefined {
	try {
		const file = path.join(directory, "install-integrity.json");
		if (fs.statSync(file).size > 8 * 1024) return undefined;
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as RuntimeInstallRecord;
		if (
			typeof value.version !== "string" ||
			typeof value.platform !== "string" ||
			typeof value.archiveSha256 !== "string" ||
			typeof value.binaryName !== "string" ||
			typeof value.harnessName !== "string"
		) {
			return undefined;
		}
		compareRuntimeVersions(value.version, value.version);
		return value;
	} catch {
		return undefined;
	}
}

export function adoptLegacyCurrentRelease(root: string, release: ResolvedRuntimeRelease): void {
	const directory = path.join(root, "current");
	const file = path.join(directory, "install-integrity.json");
	try {
		const legacy = JSON.parse(fs.readFileSync(file, "utf8")) as {
			version?: unknown;
			platform?: unknown;
			archiveSha256?: unknown;
			installedAt?: unknown;
		};
		if (
			legacy.version !== release.version ||
			legacy.platform !== release.platform ||
			legacy.archiveSha256 !== release.archiveSha256 ||
			!validRuntimeFile(path.join(directory, release.binaryName), release.binaryBytes) ||
			!validRuntimeFile(path.join(directory, release.harnessName), release.harnessBytes)
		) {
			return;
		}
		const record: RuntimeInstallRecord = {
			version: release.version,
			platform: release.platform,
			archive: release.archive,
			archiveSha256: release.archiveSha256,
			archiveBytes: release.archiveBytes,
			binaryName: release.binaryName,
			binaryBytes: release.binaryBytes,
			harnessName: release.harnessName,
			harnessBytes: release.harnessBytes,
			installedAt: typeof legacy.installedAt === "string" ? legacy.installedAt : new Date().toISOString(),
		};
		const temporary = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, file);
	} catch {
		// A legacy install is adopted only when every signed field can be proven.
	}
}

function currentManagedRecord(root: string): { record: RuntimeInstallRecord; binary: string } | undefined {
	const current = path.join(root, "current");
	const record = readInstallRecord(current);
	if (!record) return undefined;
	const binary = path.join(current, record.binaryName);
	return validRuntimeFile(binary, record.binaryBytes) ? { record, binary } : undefined;
}

function readCachedManifest(): CachedManifest | undefined {
	try {
		const file = manifestCachePath();
		if (fs.statSync(file).size > 512 * 1024) return undefined;
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as {
			checkedAt?: unknown;
			manifest?: unknown;
		};
		if (typeof value.checkedAt !== "number" || typeof value.manifest !== "string") return undefined;
		return { checkedAt: value.checkedAt, manifest: parseTrustedRuntimeManifest(value.manifest) };
	} catch {
		return undefined;
	}
}

function writeCachedManifest(manifest: TrustedRuntimeManifest): void {
	const file = manifestCachePath();
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(
		temporary,
		`${JSON.stringify({ checkedAt: Date.now(), manifest: JSON.stringify(manifest) }, null, 2)}\n`,
		{ mode: 0o600 },
	);
	fs.renameSync(temporary, file);
}

function manifestCachePath(): string {
	return path.join(runtimeRoot(), "runtime-manifest-cache.json");
}

function readCachedOfficialRelease(key: string): CachedOfficialRelease | undefined {
	try {
		const file = officialCachePath(key);
		if (fs.statSync(file).size > 256 * 1024) return undefined;
		const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CachedOfficialRelease>;
		if (
			typeof value.checkedAt !== "number" ||
			typeof value.release?.version !== "string" ||
			typeof value.release.entry?.archive !== "string"
		) {
			return undefined;
		}
		compareRuntimeVersions(value.release.version, value.release.version);
		return value as CachedOfficialRelease;
	} catch {
		return undefined;
	}
}

function writeCachedOfficialRelease(key: string, release: OfficialRegistryRelease): void {
	const file = officialCachePath(key);
	fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify({ checkedAt: Date.now(), release }, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(temporary, file);
}

function officialCachePath(key: string): string {
	return path.join(runtimeRoot(), `official-registry-${key}.json`);
}

function runtimeRoot(): string {
	return path.join(os.homedir(), ".local", "opt", "agy-acp");
}

async function withInstallLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
	fs.mkdirSync(root, { recursive: true, mode: 0o700 });
	const lock = path.join(root, ".update-lock");
	const deadline = Date.now() + INSTALL_TIMEOUT_MS;
	const owner = JSON.stringify(await installerIdentity());
	while (!tryAcquireLock(lock, owner)) {
		const observed = readOwnerFile(lock);
		if (await isAbandoned(lock, observed)) reclaimLock(lock, observed);
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for another ACP runtime update (lock: ${lock})`);
		await delay(LOCK_POLL_MS);
	}
	// Keeps the lock visibly active for installers that cannot probe this process (another host, unknown start time).
	const heartbeat = setInterval(() => {
		const now = new Date();
		try {
			fs.utimesSync(path.join(lock, OWNER_FILE), now, now);
		} catch {
			// The lock is gone; release below only removes a lock this installer still owns.
		}
	}, LOCK_HEARTBEAT_MS);
	heartbeat.unref();
	try {
		// Temporary lock directories of installers that died while acquiring or reclaiming the lock.
		await removeAbandoned(root, (entry) => /^\.update-lock\.(new|reclaim)-/.test(entry));
		return await operation();
	} finally {
		clearInterval(heartbeat);
		if (readOwnerFile(lock) === owner) fs.rmSync(lock, { recursive: true, force: true });
	}
}

/** Creates the lock with its owner record in one rename, so the lock path never exists without an owner. */
function tryAcquireLock(lock: string, owner: string): boolean {
	const pending = fs.mkdtempSync(`${lock}.new-`);
	try {
		fs.writeFileSync(path.join(pending, OWNER_FILE), owner, { mode: 0o600 });
		fs.renameSync(pending, lock);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOTEMPTY" || code === "EEXIST" || code === "EPERM") return false;
		throw error;
	} finally {
		try {
			fs.rmSync(pending, { recursive: true, force: true });
		} catch {
			// A leftover pending directory (e.g. EBUSY on Windows) is swept by a later install; it must not fail this one.
		}
	}
}

/**
 * Removes a lock judged abandoned, but only if it is still the lock that was judged: it is first moved aside
 * atomically, so a lock a live installer acquired in the meantime is put back instead of deleted.
 */
function reclaimLock(lock: string, observed: string | undefined): void {
	const moved = `${lock}.reclaim-${randomUUID()}`;
	try {
		fs.renameSync(lock, moved);
	} catch {
		// Gone already, or busy (e.g. EPERM/EBUSY on Windows while a peer reads it): the acquire loop retries.
		return;
	}
	if (readOwnerFile(moved) !== observed) {
		try {
			fs.renameSync(moved, lock);
		} catch {
			// Another installer already holds the lock path. The moved lock belongs to a live owner, so it is left in
			// place; the lock sweep removes it once that owner is gone.
		}
		return;
	}
	try {
		fs.rmSync(moved, { recursive: true, force: true });
	} catch {
		// The abandoned lock is already out of the way; the lock sweep removes what is left.
	}
}

/**
 * Removes the entries of parent selected by isLeftover whose owner is abandoned. Cleanup never fails an install:
 * an entry that cannot be read or removed (e.g. EBUSY on Windows) is skipped and retried by a later install.
 */
async function removeAbandoned(parent: string, isLeftover: (entry: string) => boolean): Promise<void> {
	let entries: string[];
	try {
		entries = fs.readdirSync(parent).filter(isLeftover);
	} catch {
		return;
	}
	for (const entry of entries) {
		const directory = path.join(parent, entry);
		try {
			if (await isAbandoned(directory)) fs.rmSync(directory, { recursive: true, force: true });
		} catch {
			// Skip this entry.
		}
	}
}

interface InstallerIdentity {
	pid: number;
	hostname: string;
	/** Process start time (see processStartTime), so a reused process id is not mistaken for the original owner. */
	startedAt?: string | undefined;
	token: string;
	/** Unused by this version; older releases judge a lock stale by this age, so keep writing it. */
	createdAt: number;
}

let ownStartTime: Promise<string | undefined> | undefined;

async function installerIdentity(): Promise<InstallerIdentity> {
	ownStartTime ??= processStartTime(process.pid);
	return {
		pid: process.pid,
		hostname: os.hostname(),
		startedAt: await ownStartTime,
		token: randomUUID(),
		createdAt: Date.now(),
	};
}

/**
 * A lock or staging directory is abandoned when its recorded owner is provably gone. When the owner cannot be
 * verified (no readable record, no recorded or readable start time, a record from another host) it is abandoned
 * only once nothing in it changed for longer than any install can take; a running install keeps its lock and
 * staging fresh.
 */
async function isAbandoned(directory: string, raw = readOwnerFile(directory)): Promise<boolean> {
	let liveness: InstallerLiveness = "unknown";
	if (raw !== undefined) {
		try {
			liveness = await installerLiveness(JSON.parse(raw) as Partial<InstallerIdentity>);
		} catch {
			// Unreadable owner: judge by age.
		}
	}
	if (liveness !== "unknown") return liveness === "dead";
	try {
		const modified = [directory, ...fs.readdirSync(directory).map((entry) => path.join(directory, entry))].map(
			(entry) => fs.statSync(entry).mtimeMs,
		);
		return Date.now() - Math.max(...modified) > LOCK_STALE_MS;
	} catch {
		return !fs.existsSync(directory);
	}
}

type InstallerLiveness = "alive" | "dead" | "unknown";

async function installerLiveness(owner: Partial<InstallerIdentity>): Promise<InstallerLiveness> {
	if (typeof owner.pid !== "number" || !Number.isInteger(owner.pid) || owner.pid <= 0) return "dead";
	const liveness = await localProcessLiveness(owner.pid, owner.startedAt);
	// The hostname of one machine can change, and process ids on another host cannot be probed: a matching local
	// process stays alive, but a missing one only proves the owner is gone when the record is from this host.
	if (liveness === "dead" && typeof owner.hostname === "string" && owner.hostname !== os.hostname()) return "unknown";
	return liveness;
}

async function localProcessLiveness(pid: number, recordedStart: unknown): Promise<InstallerLiveness> {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return "dead";
	}
	// Without both start times a live pid may have been reused by an unrelated process.
	if (typeof recordedStart !== "string") return "unknown";
	const startedAt = await processStartTime(pid);
	if (startedAt === undefined) return "unknown";
	return startedAt === recordedStart ? "alive" : "dead";
}

/**
 * On Linux, clock ticks since boot from /proc, which wall-clock steps do not move. Elsewhere, `ps` start time in
 * a fixed locale and time zone. Undefined when it cannot be read.
 */
async function processStartTime(pid: number): Promise<string | undefined> {
	if (process.platform === "linux") {
		try {
			return parseProcStatStartTime(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") return undefined;
	try {
		const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(pid)], {
			env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
			timeout: 5_000,
		});
		return stdout.trim() || undefined;
	} catch {
		return undefined;
	}
}

/** Field 22 (starttime) of /proc/<pid>/stat; fields are counted after the command name, which may contain ")". */
export function parseProcStatStartTime(stat: string): string | undefined {
	const commandEnd = stat.lastIndexOf(")");
	if (commandEnd < 0) return undefined;
	return stat.slice(commandEnd + 1).trim().split(/\s+/)[19] || undefined;
}

function readOwnerFile(directory: string): string | undefined {
	try {
		return fs.readFileSync(path.join(directory, OWNER_FILE), "utf8");
	} catch {
		return undefined;
	}
}

export function repairRuntimeExecutablePermissions(
	directory: string,
	platform: NodeJS.Platform = process.platform,
): string[] {
	if (platform === "win32") return [];
	const repaired: string[] = [];
	for (const name of ["agy_acp_server.par", "localharness_external"] as const) {
		const file = path.join(directory, name);
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new Error(`Managed ACP runtime payload is missing: ${name}`);
			}
			throw error;
		}
		if (!stat.isFile()) throw new Error(`Managed ACP runtime payload is not a regular file: ${name}`);
		const permissions = stat.mode & 0o777;
		const executablePermissions = permissions | ((permissions & 0o444) >> 2);
		if (permissions !== executablePermissions) {
			fs.chmodSync(file, executablePermissions);
			repaired.push(name);
		}
	}
	return repaired;
}

function pointCurrentAt(root: string, destination: string): void {
	const current = path.join(root, "current");
	const temporary = path.join(root, `.current-${process.pid}`);
	fs.rmSync(temporary, { recursive: true, force: true });
	fs.symlinkSync(
		process.platform === "win32" ? destination : path.relative(root, destination),
		temporary,
		process.platform === "win32" ? "junction" : "dir",
	);
	try {
		// rename(2) replaces a symlink atomically, so readers always resolve a complete install.
		fs.renameSync(temporary, current);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (!["EISDIR", "ENOTDIR", "ENOTEMPTY", "EEXIST", "EPERM"].includes(code ?? "")) throw error;
		// A legacy directory or a Windows junction cannot be replaced in place; move it
		// aside instead of deleting it first so the window without current stays minimal.
		const previous = path.join(root, `.current-previous-${process.pid}`);
		fs.rmSync(previous, { recursive: true, force: true });
		fs.renameSync(current, previous);
		try {
			fs.renameSync(temporary, current);
		} catch (publishError) {
			// Put the old pointer back so a failed swap never leaves current missing.
			fs.renameSync(previous, current);
			throw publishError;
		}
		fs.rmSync(previous, { recursive: true, force: true });
	}
}

function configureDefaultAuth(): void {
	const directory = providerAcpDirectory();
	const settingsFile = path.join(directory, "settings.json");
	const tokenFile = path.join(directory, "acp_token.json");
	if (fs.existsSync(tokenFile)) return;
	let settings: Record<string, unknown> = {};
	try {
		settings = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as Record<string, unknown>;
		if (settings.auth && typeof settings.auth === "object") return;
	} catch {
		// Create or repair settings below.
	}
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const type = process.env.GEMINI_API_KEY ? "gemini-api-key" : "oauth-personal";
	fs.writeFileSync(settingsFile, `${JSON.stringify({ ...settings, auth: { type } }, null, 2)}\n`, { mode: 0o600 });
}

export function platformKey(): string {
	if (!(process.platform === "linux" || process.platform === "darwin" || process.platform === "win32")) {
		throw new Error(`Unsupported Antigravity ACP platform: ${process.platform}`);
	}
	if (process.arch !== "x64" && process.arch !== "arm64") {
		throw new Error(`Unsupported Antigravity ACP architecture: ${process.arch}`);
	}
	const platform = process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
	const architecture = process.arch === "arm64" ? "aarch64" : "x86_64";
	return `${platform}-${architecture}`;
}

export function isMuslLinux(): boolean {
	if (process.platform !== "linux") return false;
	if (fs.existsSync("/etc/alpine-release")) return true;
	const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
	return !report?.header?.glibcVersionRuntime;
}

function validRuntimeFile(file: string, bytes: number): boolean {
	try {
		const stat = fs.statSync(file);
		return stat.isFile() && stat.size === bytes && (process.platform === "win32" || (stat.mode & 0o111) !== 0);
	} catch {
		return false;
	}
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
	if (!response.body) throw new Error("Response body is missing");
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let text = "";
	let bytes = 0;
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			if (!value) continue;
			bytes += value.byteLength;
			if (bytes > maxBytes) throw new Error(`Response exceeds ${maxBytes} bytes`);
			text += decoder.decode(value, { stream: true });
		}
		text += decoder.decode();
		return text;
	} finally {
		reader.releaseLock();
	}
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		timer.unref?.();
	});
}
