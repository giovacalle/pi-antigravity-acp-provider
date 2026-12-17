import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../scripts/refresh-runtime-manifest.mjs", import.meta.url));
const bundled = fs.readFileSync(new URL("../runtime-manifest.json", import.meta.url), "utf8");
const roots: string[] = [];
const version = "1.5.29";
const base = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-4984632496750592/`;

afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function entry(packagePath: string, args?: string[]) {
	return {
		archive: base + packagePath,
		cmd: packagePath.endsWith(".exe") ? `./${path.posix.basename(packagePath)}` : "./antigravity",
		sha256: "a".repeat(64),
		...(args ? { args } : {}),
	};
}

function nativeRegistry() {
	const args = ["acp", "--process-per-session"];
	return {
		id: "antigravity-acp",
		version,
		distribution: { binary: {
			"darwin-aarch64": entry("darwin-arm/cli_mac_arm64.tar.gz", args),
			"darwin-x86_64": entry("darwin-x64/cli_mac_x64.tar.gz", args),
			"linux-aarch64": entry("linux-arm/cli_linux_arm64.tar.gz", args),
			"linux-x86_64": entry("linux-x64/cli_linux_x64.tar.gz"),
			"windows-aarch64": entry("windows-arm/cli_windows_arm64.exe", args),
			"windows-x86_64": entry("windows-x64/cli_windows_x64.exe", args),
		} },
	};
}

function refresh(registry: ReturnType<typeof nativeRegistry>) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-refresh-test-"));
	roots.push(root);
	const manifest = path.join(root, "manifest.json");
	const requests = path.join(root, "requests");
	const mock = path.join(root, "mock-fetch.mjs");
	fs.writeFileSync(manifest, bundled);
	fs.writeFileSync(requests, "");
	fs.writeFileSync(mock, `
		import fs from "node:fs";
		globalThis.fetch = async (url) => {
			fs.appendFileSync(${JSON.stringify(requests)}, url + "\\n");
			if (url !== "https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json") {
				throw new Error("Unexpected download");
			}
			return Response.json(${JSON.stringify(registry)});
		};
	`);
	const result = spawnSync(process.execPath, ["--import", mock, script, manifest], { encoding: "utf8" });
	expect(fs.readFileSync(manifest, "utf8")).toBe(bundled);
	expect(fs.readFileSync(requests, "utf8").trim().split("\n")).toEqual([
		"https://raw.githubusercontent.com/agentclientprotocol/registry/main/antigravity-acp/agent.json",
	]);
	return result;
}

describe("managed runtime manifest refresh", () => {
	it("reports the native CLI as pending without downloading or changing the signed catalog", () => {
		const result = refresh(nativeRegistry());
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(`${version} is pending managed support`);
	});

	it.each([
		["wrong platform", { archive: base + "linux-arm/cli_linux_arm64.tar.gz" }],
		["wrong version", { archive: base.replace("1.5.29-", "1.5.28-") + "linux-x64/cli_linux_x64.tar.gz" }],
		["unexpected origin", { archive: base.replace("storage.googleapis.com", "example.com") + "linux-x64/cli_linux_x64.tar.gz" }],
		["different build", { archive: base.replace("4984632496750592", "123") + "linux-x64/cli_linux_x64.tar.gz" }],
		["missing digest", { sha256: undefined }],
		["wrong command", { cmd: "./other" }],
		["unexpected arguments", { args: ["acp", "--other"] }],
		["mixed with a legacy ZIP", { archive: "https://dl.google.com/agy-extensions/releases/agy-acp-server-1.5.29-linux-x86_64.zip" }],
	] as const)("rejects %s rather than silently keeping the catalog", (_label, change) => {
		const registry = nativeRegistry();
		Object.assign(registry.distribution.binary["linux-x86_64"], change);
		const result = refresh(registry);
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain("Unexpected native CLI registry metadata for linux-x86_64");
	});
});
