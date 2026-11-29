import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	DEFAULT_CONFIG_PATH,
	LEGACY_GEMINI_CONFIG_PATH,
	loadConfig,
	resolveConfigPath,
	resolveConfigRoot,
	resolvePiAgentDir,
	savePermissionMode,
	saveRuntimeUpdateMode,
	saveToolActivityMode,
	isToolActivityMode,
} from "../src/config.js";

const directories: string[] = [];
const originalPiCodingAgentDir = process.env.PI_CODING_AGENT_DIR;
const defaultToolSettings = { nativeWorkflows: false, disabledTools: [] };
const defaultProcessSettings = { sharedProcess: false, maxSessionsPerProcess: 4 };

afterEach(() => {
	vi.restoreAllMocks();
	if (originalPiCodingAgentDir === undefined) {
		delete process.env.PI_CODING_AGENT_DIR;
	} else {
		process.env.PI_CODING_AGENT_DIR = originalPiCodingAgentDir;
	}
	for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe("context window configuration", () => {
	function configFile() {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-context-window-"));
		directories.push(directory);
		return path.join(directory, "config.json");
	}

	it.each([65_537, 600_000, 1_000_000])("preserves a valid %i-token override when writing other settings", (contextWindow) => {
		const file = configFile();
		fs.writeFileSync(file, JSON.stringify({ contextWindow }));
		expect(loadConfig(file).contextWindow).toBe(contextWindow);
		saveToolActivityMode("off", file);
		expect(loadConfig(file)).toMatchObject({ contextWindow, toolActivity: "off" });
	});

	it.each([-1, 0, 65_535, 65_536, 600_000.5, 1_000_001, "600000", null, true])("rejects %j instead of defaulting silently", (contextWindow) => {
		const file = configFile();
		fs.writeFileSync(file, JSON.stringify({ contextWindow }));
		expect(() => loadConfig(file)).toThrow(`Invalid contextWindow in ${file}: expected an integer from 65537 to 1000000.`);
	});
});

describe("permission configuration", () => {
	it("defaults to yolo and persists an explicit safer mode", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-config-"));
		directories.push(directory);
		const file = path.join(directory, "nested", "config.json");
		expect(loadConfig(file)).toEqual({ permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });
		saveRuntimeUpdateMode("notify", file);
		savePermissionMode("auto_edit", file);
		saveToolActivityMode("off", file);
		expect(loadConfig(file)).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "off", ...defaultToolSettings, ...defaultProcessSettings });
	});

	it("requires an explicit native workflow opt-in and preserves it when saving other settings", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-workflows-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");
		for (const value of [undefined, false, "true", 1, null]) {
			fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: value }));
			expect(loadConfig(file).nativeWorkflows).toBe(false);
		}
		fs.writeFileSync(file, JSON.stringify({ nativeWorkflows: true }));
		savePermissionMode("default", file);
		saveRuntimeUpdateMode("manual", file);
		saveToolActivityMode("off", file);
		expect(loadConfig(file).nativeWorkflows).toBe(true);
	});

	it("keeps an empty allowlist distinct from an absent one and preserves tool lists when saving other settings", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-native-tools-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");

		expect(loadConfig(file)).not.toHaveProperty("enabledTools");
		fs.writeFileSync(file, JSON.stringify({ enabledTools: "view_file", disabledTools: false }));
		expect(loadConfig(file).enabledTools).toEqual([]);
		expect(loadConfig(file).disabledTools).toEqual([]);

		fs.writeFileSync(file, JSON.stringify({ enabledTools: ["search_web", "", 1, " search_web ", "read_url_content"], disabledTools: [" view_file ", null, "view_file"] }));
		expect(loadConfig(file)).toMatchObject({ enabledTools: ["search_web", "read_url_content"], disabledTools: ["view_file"] });

		fs.writeFileSync(file, JSON.stringify({ enabledTools: [], disabledTools: ["view_file"] }));
		savePermissionMode("default", file);
		saveRuntimeUpdateMode("notify", file);
		saveToolActivityMode("off", file);
		expect(loadConfig(file)).toMatchObject({ enabledTools: [], disabledTools: ["view_file"] });
	});

	it("validates and persists toolActivity modes while defaulting invalid values to compact", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-tool-activity-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");

		expect(isToolActivityMode("off")).toBe(true);
		expect(isToolActivityMode("compact")).toBe(true);
		expect(isToolActivityMode("full")).toBe(true);
		expect(isToolActivityMode("verbose")).toBe(false);

		fs.writeFileSync(file, JSON.stringify({ permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "bogus" }));
		expect(loadConfig(file).toolActivity).toBe("compact");

		saveToolActivityMode("full", file);
		expect(loadConfig(file).toolActivity).toBe("full");
		saveToolActivityMode("compact", file);
		expect(loadConfig(file).toolActivity).toBe("compact");
	});

	it("resolves default agent directory and config paths when PI_CODING_AGENT_DIR is unset", () => {
		delete process.env.PI_CODING_AGENT_DIR;
		const defaultAgentDir = path.join(os.homedir(), ".pi", "agent");
		expect(resolvePiAgentDir()).toBe(defaultAgentDir);
		expect(resolveConfigRoot()).toBe(path.join(defaultAgentDir, "antigravity-acp-provider"));
		expect(resolveConfigPath()).toBe(path.join(defaultAgentDir, "antigravity-acp-provider", "config.json"));
		expect(DEFAULT_CONFIG_PATH).toBe(path.join(defaultAgentDir, "antigravity-acp-provider", "config.json"));
		expect(LEGACY_GEMINI_CONFIG_PATH).toBe(path.join(defaultAgentDir, "gemini-acp-provider", "config.json"));
	});

	it("respects PI_CODING_AGENT_DIR environment variable", () => {
		// Never inherit a developer's real permission configuration in this test.
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "isolated-home-"));
		directories.push(fakeHome);
		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		const customAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "custom-agent-"));
		directories.push(customAgentDir);
		process.env.PI_CODING_AGENT_DIR = customAgentDir;

		expect(resolvePiAgentDir()).toBe(customAgentDir);
		expect(resolveConfigRoot()).toBe(path.join(customAgentDir, "antigravity-acp-provider"));
		expect(resolveConfigPath()).toBe(path.join(customAgentDir, "antigravity-acp-provider", "config.json"));

		expect(loadConfig()).toEqual({ permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });
		savePermissionMode("default");
		expect(loadConfig()).toEqual({ permissions: "default", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });

		const configFile = path.join(customAgentDir, "antigravity-acp-provider", "config.json");
		expect(fs.existsSync(configFile)).toBe(true);
	});

	it("expands tilde in PI_CODING_AGENT_DIR", () => {
		process.env.PI_CODING_AGENT_DIR = "~/test-agent-dir";
		expect(resolvePiAgentDir()).toBe(path.join(os.homedir(), "test-agent-dir"));

		process.env.PI_CODING_AGENT_DIR = "~";
		expect(resolvePiAgentDir()).toBe(os.homedir());
	});

	it("falls back to default when PI_CODING_AGENT_DIR is empty or whitespace", () => {
		const defaultAgentDir = path.join(os.homedir(), ".pi", "agent");

		process.env.PI_CODING_AGENT_DIR = "";
		expect(resolvePiAgentDir()).toBe(defaultAgentDir);

		process.env.PI_CODING_AGENT_DIR = "   ";
		expect(resolvePiAgentDir()).toBe(defaultAgentDir);
	});

	it("migrates legacy gemini-acp-provider configuration from default agent directory", () => {
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fake-gemini-home-"));
		directories.push(fakeHome);
		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
		delete process.env.PI_CODING_AGENT_DIR;

		const legacyDir = path.join(fakeHome, ".pi", "agent", "gemini-acp-provider");
		fs.mkdirSync(legacyDir, { recursive: true });
		fs.writeFileSync(
			path.join(legacyDir, "config.json"),
			JSON.stringify({ permissions: "auto_edit", runtimeUpdates: "manual" }),
		);

		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "manual", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });
		const targetFile = path.join(fakeHome, ".pi", "agent", "antigravity-acp-provider", "config.json");
		expect(fs.existsSync(targetFile)).toBe(true);
	});

	it("migrates configuration from default Pi agent directory when PI_CODING_AGENT_DIR is custom", () => {
		const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "fake-home-"));
		directories.push(fakeHome);
		vi.spyOn(os, "homedir").mockReturnValue(fakeHome);

		const defaultAntigravityDir = path.join(fakeHome, ".pi", "agent", "antigravity-acp-provider");
		fs.mkdirSync(defaultAntigravityDir, { recursive: true });
		fs.writeFileSync(
			path.join(defaultAntigravityDir, "config.json"),
			JSON.stringify({ permissions: "auto_edit", runtimeUpdates: "notify" }),
		);

		const customAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "custom-agent-migrate-"));
		directories.push(customAgentDir);
		process.env.PI_CODING_AGENT_DIR = customAgentDir;

		expect(loadConfig()).toEqual({ permissions: "auto_edit", runtimeUpdates: "notify", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });
		const targetFile = path.join(customAgentDir, "antigravity-acp-provider", "config.json");
		expect(fs.existsSync(targetFile)).toBe(true);
		expect(fs.readFileSync(path.join(defaultAntigravityDir, "config.json"), "utf8")).toBe(
			JSON.stringify({ permissions: "auto_edit", runtimeUpdates: "notify" }),
		);
		if (process.platform !== "win32") expect(fs.statSync(targetFile).mode & 0o777).toBe(0o600);
	});

	it("reads the shared process options, where invalid values use the defaults", () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "antigravity-acp-config-"));
		directories.push(directory);
		const file = path.join(directory, "config.json");
		fs.writeFileSync(file, JSON.stringify({ sharedProcess: true, maxSessionsPerProcess: 2 }));
		expect(loadConfig(file)).toMatchObject({ sharedProcess: true, maxSessionsPerProcess: 2 });
		saveRuntimeUpdateMode("manual", file);
		expect(loadConfig(file)).toMatchObject({ sharedProcess: true, maxSessionsPerProcess: 2 });
		for (const invalid of [0, -1, 2.5, "2"]) {
			fs.writeFileSync(file, JSON.stringify({ sharedProcess: "true", maxSessionsPerProcess: invalid }));
			expect(loadConfig(file)).toMatchObject({ sharedProcess: false, maxSessionsPerProcess: 4 });
		}
	});

	it("does not overwrite an existing custom profile or copy saved sessions", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-migration-"));
		directories.push(root);
		vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
		const source = path.join(root, "home", ".pi", "agent", "antigravity-acp-provider");
		fs.mkdirSync(source, { recursive: true });
		fs.writeFileSync(path.join(source, "config.json"), JSON.stringify({ permissions: "yolo", runtimeUpdates: "automatic" }));
		fs.writeFileSync(path.join(source, "sessions.json"), "[]");
		process.env.PI_CODING_AGENT_DIR = path.join(root, "custom");
		const target = resolveConfigPath();
		fs.mkdirSync(path.dirname(target), { recursive: true });
		const existing = JSON.stringify({ permissions: "default", runtimeUpdates: "manual" });
		fs.writeFileSync(target, existing);
		expect(loadConfig()).toEqual({ permissions: "default", runtimeUpdates: "manual", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });
		expect(fs.readFileSync(target, "utf8")).toBe(existing);
		fs.unlinkSync(target);
		expect(loadConfig()).toEqual({ permissions: "yolo", runtimeUpdates: "automatic", toolActivity: "compact", ...defaultToolSettings, ...defaultProcessSettings });
		expect(fs.existsSync(path.join(path.dirname(target), "sessions.json"))).toBe(false);
		expect(fs.existsSync(path.join(source, "sessions.json"))).toBe(true);
	});
});
