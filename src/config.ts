import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_CONTEXT_WINDOW, MAX_OUTPUT_TOKENS } from "./models.js";

export type PermissionMode = "default" | "auto_edit" | "yolo";
export type RuntimeUpdateMode = "automatic" | "notify" | "manual";
export type ToolActivityMode = "off" | "compact" | "full";

export interface AntigravityAcpConfig {
	permissions: PermissionMode;
	runtimeUpdates: RuntimeUpdateMode;
	toolActivity: ToolActivityMode;
	contextWindow?: number;
	nativeWorkflows: boolean;
	enabledTools?: string[];
	disabledTools: string[];
	/** Run concurrent sessions of one account on a shared ACP process. */
	sharedProcess: boolean;
	maxSessionsPerProcess: number;
}

// About 840 MB with four live sessions on one Antigravity server.
export const DEFAULT_MAX_SESSIONS_PER_PROCESS = 4;

export function resolvePiAgentDir(): string {
	const custom = process.env.PI_CODING_AGENT_DIR?.trim();
	if (custom) {
		return custom === "~" || custom.startsWith("~/")
			? path.join(os.homedir(), custom.slice(1))
			: custom;
	}
	return path.join(os.homedir(), ".pi", "agent");
}

export function resolveConfigRoot(): string {
	return path.join(resolvePiAgentDir(), "antigravity-acp-provider");
}

// agy writes files (skills/system/…) into the cwd of a session. Sessions that only read
// models, quota or auth use this folder, so they do not write into the user's workspace.
export function resolveUtilityCwd(): string {
	const dir = path.join(resolveConfigRoot(), "utility-cwd");
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

export function resolveConfigPath(): string {
	return path.join(resolveConfigRoot(), "config.json");
}

export function resolveDefaultPiConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "antigravity-acp-provider", "config.json");
}

export function resolveLegacyGeminiConfigPath(): string {
	return path.join(os.homedir(), ".pi", "agent", "gemini-acp-provider", "config.json");
}

export const DEFAULT_CONFIG_PATH = resolveDefaultPiConfigPath();
export const LEGACY_GEMINI_CONFIG_PATH = resolveLegacyGeminiConfigPath();

export function loadConfig(file = resolveConfigPath()): AntigravityAcpConfig {
	if (file === resolveConfigPath()) migrateConfig(file);
	const parsed = readConfig(file);
	const contextWindow = parsed.contextWindow;
	if (contextWindow !== undefined && (typeof contextWindow !== "number" || !Number.isInteger(contextWindow) ||
		contextWindow <= MAX_OUTPUT_TOKENS || contextWindow > MAX_CONTEXT_WINDOW)) {
		throw new Error(`Invalid contextWindow in ${file}: expected an integer from ${MAX_OUTPUT_TOKENS + 1} to ${MAX_CONTEXT_WINDOW}.`);
	}
	return {
		permissions: isPermissionMode(parsed.permissions) ? parsed.permissions : "yolo",
		runtimeUpdates: isRuntimeUpdateMode(parsed.runtimeUpdates) ? parsed.runtimeUpdates : "automatic",
		toolActivity: isToolActivityMode(parsed.toolActivity) ? parsed.toolActivity : "compact",
		...(contextWindow === undefined ? {} : { contextWindow }),
		nativeWorkflows: parsed.nativeWorkflows === true,
		...(parsed.enabledTools === undefined ? {} : { enabledTools: parseToolNames(parsed.enabledTools) }),
		disabledTools: parseToolNames(parsed.disabledTools),
		sharedProcess: parsed.sharedProcess === true,
		maxSessionsPerProcess: Number.isSafeInteger(parsed.maxSessionsPerProcess) && (parsed.maxSessionsPerProcess as number) >= 1
			? parsed.maxSessionsPerProcess as number
			: DEFAULT_MAX_SESSIONS_PER_PROCESS,
	};
}

function readConfig(file: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch {
		// Missing or malformed configuration uses the documented defaults.
	}
	return {};
}

function parseToolNames(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [...new Set(value.filter((entry): entry is string => typeof entry === "string").map((name) => name.trim()).filter(Boolean))];
}

export function savePermissionMode(mode: PermissionMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), permissions: mode }, file);
}

export function saveRuntimeUpdateMode(mode: RuntimeUpdateMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), runtimeUpdates: mode }, file);
}

export function saveToolActivityMode(mode: ToolActivityMode, file = resolveConfigPath()): void {
	writeConfig({ ...loadConfig(file), toolActivity: mode }, file);
}

function writeConfig(config: AntigravityAcpConfig, file: string): void {
	const directory = path.dirname(file);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const temporary = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(temporary, file);
}

function migrateConfig(targetFile = resolveConfigPath()): void {
	if (fs.existsSync(targetFile)) return;

	const defaultPiConfig = resolveDefaultPiConfigPath();
	if (targetFile !== defaultPiConfig && fs.existsSync(defaultPiConfig)) {
		copyConfig(defaultPiConfig, targetFile);
		return;
	}

	const legacyGeminiConfig = resolveLegacyGeminiConfigPath();
	if (fs.existsSync(legacyGeminiConfig)) {
		copyConfig(legacyGeminiConfig, targetFile);
		return;
	}
}

function copyConfig(source: string, destination: string): void {
	try {
		fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
		fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
		fs.chmodSync(destination, 0o600);
	} catch {
		// Migration is best-effort; defaults remain available.
	}
}

export function isPermissionMode(value: unknown): value is PermissionMode {
	return value === "default" || value === "auto_edit" || value === "yolo";
}

export function isRuntimeUpdateMode(value: unknown): value is RuntimeUpdateMode {
	return value === "automatic" || value === "notify" || value === "manual";
}

export function isToolActivityMode(value: unknown): value is ToolActivityMode {
	return value === "off" || value === "compact" || value === "full";
}

export function permissionModeLabel(mode: PermissionMode): string {
	if (mode === "auto_edit") return "auto-edit";
	return mode;
}
