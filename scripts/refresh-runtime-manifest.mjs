import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Open } from "unzipper";

// Reuse the client-side validators so this script can never approve a
// manifest that installed providers would reject.
import {
	compareRuntimeVersions,
	isRuntimePlatform,
	validateGoogleArchiveUrl,
	validateRuntimeReleases,
} from "../src/acp/runtime-manifest.ts";

const REGISTRY_URL =
	"https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json";
// Detect the native CLI layout without making it a trusted download source.
const NATIVE_CLI_ROOT = "https://storage.googleapis.com/antigravity-public/antigravity-cli/";
const NATIVE_CLI_PACKAGES = {
	"darwin-aarch64": ["darwin-arm", "cli_mac_arm64.tar.gz"],
	"darwin-x86_64": ["darwin-x64", "cli_mac_x64.tar.gz"],
	"linux-aarch64": ["linux-arm", "cli_linux_arm64.tar.gz"],
	"linux-x86_64": ["linux-x64", "cli_linux_x64.tar.gz"],
	"windows-aarch64": ["windows-arm", "cli_windows_arm64.exe"],
	"windows-x86_64": ["windows-x64", "cli_windows_x64.exe"],
};
const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;
const manifestPath = path.resolve(process.argv[2] ?? "runtime-manifest.json");
const response = await fetch(REGISTRY_URL, { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error(`ACP registry returned HTTP ${response.status}`);
const registry = await response.json();
const version = String(registry.version ?? "");
if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`Invalid registry version: ${version}`);
const entries = registry.distribution?.binary;
if (!entries || typeof entries !== "object") throw new Error("Registry binary distribution is missing");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
if (manifest.releases.some((release) => release.version === version)) {
	console.log(`Antigravity ACP ${version} is already present in the signed manifest.`);
	process.exit(0);
}

const supportedEntries = Object.entries(entries).filter(([platform]) => isRuntimePlatform(platform));
if (supportedEntries.some(([, entry]) => typeof entry?.archive === "string" && entry.archive.startsWith(NATIVE_CLI_ROOT))) {
	if (registry.id !== "antigravity-acp") throw new Error("Unexpected native CLI registry identity");
	let build;
	for (const [platform, entry] of supportedEntries) {
		const [directory, filename] = NATIVE_CLI_PACKAGES[platform];
		const prefix = `${NATIVE_CLI_ROOT}${version}-`;
		const suffix = `/${directory}/${filename}`;
		const archive = entry?.archive;
		const buildId = typeof archive === "string" && archive.startsWith(prefix) && archive.endsWith(suffix)
			? archive.slice(prefix.length, -suffix.length)
			: "";
		const command = platform.startsWith("windows-") ? `./${filename}` : "./antigravity";
		const args = entry?.args;
		if (
			!buildId || /[^0-9]/u.test(buildId) ||
			(build !== undefined && buildId !== build) ||
			entry?.cmd !== command ||
			typeof entry?.sha256 !== "string" ||
			entry.sha256.length !== 64 || /[^a-f0-9]/u.test(entry.sha256) ||
			(args !== undefined && (!Array.isArray(args) || args.length !== 2 ||
				args[0] !== "acp" || args[1] !== "--process-per-session"))
		) throw new Error(`Unexpected native CLI registry metadata for ${platform}`);
		build = buildId;
	}
	// The public signed catalog also serves existing installers that only
	// understand the two-file ACP ZIP. Do not publish an incompatible entry.
	console.log(`::warning::Antigravity CLI ${version} is pending managed support. Keeping the signed catalog unchanged.`);
	process.exit(0);
}

const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-runtime-manifest-"));
try {
	const platforms = {};
	for (const [platform, entry] of Object.entries(entries)) {
		if (!isRuntimePlatform(platform)) {
			console.log(`::warning::Skipping registry platform the provider cannot run on: ${platform}`);
			continue;
		}
		const windows = platform.startsWith("windows-");
		const binaryName = windows ? "agy_acp_server.exe" : "agy_acp_server.par";
		const harnessName = windows ? "localharness_external.exe" : "localharness_external";
		try {
			validateGoogleArchiveUrl(entry.archive, version);
		} catch (cause) {
			throw new Error(`Untrusted registry archive URL for ${platform}: ${entry.archive}`, { cause });
		}
		const commandName = path.posix.basename(String(entry.cmd ?? binaryName).replaceAll("\\", "/"));
		if (commandName !== binaryName) throw new Error(`Unexpected registry command for ${platform}`);
		const archivePath = path.join(temporary, `${platform}.zip`);
		console.log(`Downloading ${platform}…`);
		const downloaded = await download(entry.archive, archivePath);
		const archive = await Open.file(archivePath);
		if (archive.files.length !== 2) throw new Error(`${platform} archive must contain exactly two files`);
		const binary = archive.files.find((file) => file.path === binaryName);
		const harness = archive.files.find((file) => file.path === harnessName);
		for (const file of [binary, harness]) {
			if (
				!file ||
				file.type !== "File" ||
				file.path.includes("/") ||
				file.path.includes("\\") ||
				![0, 8].includes(file.compressionMethod) ||
				!Number.isSafeInteger(file.uncompressedSize) ||
				file.uncompressedSize <= 0
			) {
				throw new Error(`${platform} archive contains an unsafe runtime file`);
			}
		}
		platforms[platform] = {
			archive: entry.archive,
			archiveSha256: downloaded.sha256,
			archiveBytes: downloaded.bytes,
			binaryName,
			binaryBytes: binary.uncompressedSize,
			harnessName,
			harnessBytes: harness.uncompressedSize,
			args: Array.isArray(entry.args) ? entry.args : [],
		};
		fs.rmSync(archivePath, { force: true });
	}
	if (Object.keys(platforms).length === 0) throw new Error(`Registry has no supported platforms for ${version}`);
	const releases = [...manifest.releases, { version, platforms }]
		.sort((left, right) => compareRuntimeVersions(left.version, right.version))
		.slice(-5);
	validateRuntimeReleases(releases);
	manifest.generatedAt = new Date().toISOString();
	manifest.releases = releases;
	manifest.signature = "";
	fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
	console.log(`Added Antigravity ACP ${version}; sign runtime-manifest.json before publishing.`);
} finally {
	fs.rmSync(temporary, { recursive: true, force: true });
}

async function download(url, destination) {
	const response = await fetch(url, { signal: AbortSignal.timeout(45 * 60_000) });
	if (!response.ok || !response.body) throw new Error(`Download returned HTTP ${response.status}`);
	const hash = createHash("sha256");
	let bytes = 0;
	const meter = new TransformStream({
		transform(chunk, controller) {
			bytes += chunk.byteLength;
			if (bytes > MAX_ARCHIVE_BYTES) throw new Error("Runtime archive exceeded the 4 GiB safety limit");
			hash.update(chunk);
			controller.enqueue(chunk);
		},
	});
	await pipeline(response.body.pipeThrough(meter), fs.createWriteStream(destination, { flags: "wx", mode: 0o600 }));
	return { bytes, sha256: hash.digest("hex") };
}