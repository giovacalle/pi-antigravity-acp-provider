import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { describeCredentialStorage, providerAcpEnvironment } from "../src/acp/credential-storage.js";
import { errorMessage } from "../src/acp/errors.js";
import { NATIVE_AUTH_GUIDANCE } from "../src/acp/native-cli.js";
import { resolveAntigravityAcpEntry } from "../src/acp/process.js";
import {
	checkAntigravityAcpUpdate,
	inspectRuntimeSetup,
	updateAntigravityAcpRuntime,
} from "../src/acp/setup.js";
import {
	isPermissionMode,
	isRuntimeUpdateMode,
	isToolActivityMode,
	loadConfig,
	permissionModeLabel,
	savePermissionMode,
	saveRuntimeUpdateMode,
	saveToolActivityMode,
	type PermissionMode,
} from "../src/config.js";
import {
	ACP_PROTOCOL_VERSION,
	ACP_SDK_VERSION,
	PACKAGE_VERSION,
	QUOTA_REQUEST_CHANNEL,
	QUESTION_TOOL_NAME,
} from "../src/constants.js";
import type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";
import { PROVIDER_ID } from "../src/models.js";
import {
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
	type AntigravityConnectionFactory,
	type PermissionToolResult,
} from "../src/runtime.js";
import { acquireSharedRuntime, releaseSharedRuntime } from "../src/shared-runtime.js";
import { runSetupWizard } from "../src/wizard.js";
import { completeAntigravityArguments } from "./command-completions.js";
import { QUESTION_HISTORY_LIMIT } from "../src/acp/elicitation.js";
import { answerQuestionForm } from "./elicitation.js";

export type { AntigravityQuotaSnapshot } from "../src/acp/usage-quota.js";

// Instances sharing an event bus all hear each request; the first to claim it replies. Pi loads every
// instance without a module cache, so the claims live on globalThis.
const CLAIMED_QUOTA_REQUESTS = Symbol.for("pi-antigravity-acp:quota-requests");
const claimSlots = globalThis as unknown as Record<symbol, WeakSet<object> | undefined>;
const claimedQuotaRequests = (claimSlots[CLAIMED_QUOTA_REQUESTS] ??= new WeakSet());

export default function antigravityAcpExtension(pi: ExtensionAPI): void {
	registerAntigravityAcp(pi);
}

export function registerAntigravityAcp(pi: ExtensionAPI, connectionFactory?: AntigravityConnectionFactory): void {
	const shared = acquireSharedRuntime(connectionFactory);
	const { runtime, provider } = shared;
	pi.registerProvider(provider);

	function helperLoadout(names: string[], providerId: string | undefined): string[] {
		const helpers = [PERMISSION_TOOL_NAME, QUESTION_TOOL_NAME];
		const registered = providerId === provider.id ? pi.getAllTools() : [];
		const required = helpers.filter((name) => registered.some((tool) => tool.name === name) &&
			(name !== PERMISSION_TOOL_NAME || runtime.getPermissionMode() !== "yolo"));
		const next = names.filter((name) => !helpers.includes(name) || required.includes(name));
		for (const name of required) if (!next.includes(name)) next.push(name);
		return next.length === names.length && next.every((name, index) => name === names[index]) ? names : next;
	}

	function syncHelperTools(providerId: string | undefined): void {
		const active = pi.getActiveTools();
		const next = helperLoadout(active, providerId);
		if (next !== active) pi.setActiveTools(next);
	}

	let modelRegistry: ExtensionContext["modelRegistry"] | undefined;
	async function readQuota(registry: typeof modelRegistry) {
		if (runtime.usesNativeCli) return runtime.quota(undefined);
		const key = await registry?.getApiKeyForProvider(PROVIDER_ID);
		if (!key) throw new Error("Sign in with /login antigravity-acp before checking quota.");
		return runtime.quota(key);
	}

	// Other extensions ask for quota with `{ reply }` and get exactly one `{ ok, quota | error }`.
	const unsubscribeQuota = pi.events.on(QUOTA_REQUEST_CHANNEL, (data) => {
		const reply = (data as { reply?: unknown } | undefined)?.reply;
		if (typeof reply !== "function" || claimedQuotaRequests.has(data as object)) return;
		claimedQuotaRequests.add(data as object);
		void readQuota(modelRegistry).then(
			(quota) => ({ ok: true as const, quota }),
			(error: unknown) => ({ ok: false as const, error: errorMessage(error) }),
		).then((result) => {
			try {
				reply(result);
			} catch {
				// A failing listener must not get a second reply.
			}
		});
	});

	pi.registerTool({
		name: PERMISSION_TOOL_NAME,
		exposure: "model-only",
		defaultActive: false,
		label: "Antigravity ACP Permission",
		description: "Presents an Antigravity ACP permission request to the user. Only call IDs emitted by the provider are valid.",
		parameters: Type.Object({ requestId: Type.String({ minLength: 1, maxLength: 128 }) }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const request = runtime.getPermission(params.requestId);
			if (!request) throw new Error("This Antigravity permission request is missing, expired, or already used");
			const labels = request.options.map(
				(option, index) => `${index + 1}. ${option.label} [${option.kind.replaceAll("_", " ")}]`,
			);
			let selected: string | undefined;
			try {
				selected = await ctx.ui.select(request.title, labels);
			} catch {
				// Print/RPC/headless modes deny when no interactive selector is available.
			}
			const selectedIndex = selected === undefined ? -1 : labels.indexOf(selected);
			const optionId = selectedIndex < 0 ? undefined : request.options[selectedIndex]?.id;
			const details: PermissionToolResult = {
				kind: PERMISSION_RESULT_KIND,
				requestId: request.id,
				...(optionId === undefined ? {} : { optionId }),
				cancelled: optionId === undefined,
			};
			return {
				content: [
					{
						type: "text",
						text: optionId === undefined ? "Permission denied." : `Permission decision recorded: ${selected}`,
					},
				],
				details,
			};
		},
	});

	pi.registerTool({
		name: QUESTION_TOOL_NAME,
		exposure: "model-only",
		defaultActive: false,
		label: "Antigravity Question",
		description: "Answers a question emitted by Antigravity ACP. Only request IDs emitted by the provider are valid.",
		parameters: Type.Object({
			requestId: Type.String({ minLength: 1, maxLength: 128 }),
			question: Type.String({ maxLength: QUESTION_HISTORY_LIMIT }),
		}),
		executionMode: "sequential",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const form = runtime.getQuestion(params.requestId);
			if (!form) throw new Error("This Antigravity question is missing, expired, or already answered");
			const response = ctx.hasUI ? await answerQuestionForm(form, ctx.ui, signal) : { action: "cancel" as const };
			return { content: [{ type: "text", text: JSON.stringify(response) }], details: response };
		},
	});

	const commandDefinition = {
		description: "Set up, inspect, update, or configure Google Antigravity ACP",
		getArgumentCompletions: completeAntigravityArguments,
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const command = args.trim() || "doctor";
			if (command === "setup") {
				await runSetupWizard(ctx, runtime);
				return;
			}
			if (command === "update" || command === "update-runtime") {
				if (runtime.usesNativeCli) {
					ctx.ui.notify("Update the native agy CLI with its own installer.", "info");
					return;
				}
				const result = await updateAntigravityAcpRuntime((message) => ctx.ui.notify(message, "info"));
				ctx.ui.notify(
					result.changed
						? `Installed verified Antigravity ACP ${result.version}. Restart Pi to move active sessions to it.`
						: `Antigravity ACP ${result.version} is already the latest signed release.`,
					"info",
				);
				return;
			}
			if (command === "updates" || command.startsWith("updates ")) {
				if (runtime.usesNativeCli) {
					ctx.ui.notify("Native agy CLI updates are managed outside Pi.", "info");
					return;
				}
				const requested = command.slice("updates".length).trim();
				if (!requested) {
					ctx.ui.notify(`Antigravity runtime updates: ${loadConfig().runtimeUpdates}`, "info");
					return;
				}
				if (!isRuntimeUpdateMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp updates [automatic|notify|manual]",
						"warning",
					);
					return;
				}
				saveRuntimeUpdateMode(requested);
				ctx.ui.notify(`Antigravity runtime updates: ${requested}`, "info");
				return;
			}
			if (command === "logout" || command === "account" || command === "switch-account") {
				if (runtime.usesNativeCli) {
					ctx.ui.notify(NATIVE_AUTH_GUIDANCE, "info");
					return;
				}
				await runtime.logout();
				ctx.ui.notify(
					"Cleared this Pi profile's Google login and saved ACP sessions. Use /logout to remove the Pi sign-in record, or /login antigravity-acp to choose another account.",
					"info",
				);
				return;
			}
			if (command === "quota") {
				const quota = await readQuota(ctx.modelRegistry).then(
					formatQuota,
					(error: unknown) => `Antigravity quota: unavailable (${errorMessage(error)})`,
				);
				ctx.ui.notify([quota, formatMetrics((await runtime.snapshot()).metrics)].join("\n"), "info");
				return;
			}
			if (command === "models") {
				const result = await ctx.modelRegistry.refresh({ providers: [provider.id], allowNetwork: true, force: true });
				const error = result.errors.get(provider.id);
				if (result.aborted || error) {
					ctx.ui.notify(
						error
							? `Antigravity model refresh failed: ${errorMessage(error)}`
							: "Antigravity model refresh was cancelled",
						"warning",
					);
					return;
				}
				ctx.ui.notify(`Antigravity models: ${provider.getModels().map((model) => model.id).join(", ")}`, "info");
				return;
			}
			if (command === "qualify") {
				await runSetupWizard(ctx, runtime);
				return;
			}
			if (command === "permissions" || command.startsWith("permissions ")) {
				let requested = command.slice("permissions".length).trim().replaceAll("-", "_");
				if (!requested) {
					const choices = [
						"yolo — allow commands and edits automatically (default)",
						"auto-edit — allow edits automatically; commands may ask",
						"default — ask before sensitive operations",
					];
					const selected = await ctx.ui.select("Antigravity permission mode", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!.replaceAll("-", "_");
				}
				if (!isPermissionMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp permissions [default|auto-edit|yolo]",
						"warning",
					);
					return;
				}
				const mode: PermissionMode = requested;
				await runtime.setPermissionMode(mode);
				syncHelperTools(ctx.model?.provider);
				savePermissionMode(mode);
				ctx.ui.notify(
					mode === "yolo"
						? "Antigravity permission mode: yolo. Commands and edits may run without confirmation."
						: `Antigravity permission mode: ${permissionModeLabel(mode)}.`,
					mode === "yolo" ? "warning" : "info",
				);
				return;
			}
			if (command === "tool-activity" || command.startsWith("tool-activity ")) {
				let requested = command.slice("tool-activity".length).trim().toLowerCase();
				if (!requested) {
					const choices = [
						"compact — show one line when an Antigravity tool starts (default)",
						"off — hide Antigravity tool activity in thinking blocks",
						"full — show all Antigravity tool calls, updates, and output details",
					];
					const selected = await ctx.ui.select("Antigravity tool activity", choices);
					if (!selected) return;
					requested = selected.split(" ", 1)[0]!;
				}
				if (!isToolActivityMode(requested)) {
					ctx.ui.notify(
						"Usage: /antigravity-acp tool-activity [off|compact|full]",
						"warning",
					);
					return;
				}
				runtime.setToolActivityMode(requested);
				saveToolActivityMode(requested);
				ctx.ui.notify(`Antigravity tool activity: ${requested}`, "info");
				return;
			}
			const verbose = command === "doctor --verbose";
			if (command !== "doctor" && command !== "status" && !verbose) {
				ctx.ui.notify(
					"Usage: /antigravity-acp [setup|doctor|status|quota|models|update|updates|logout|account|qualify|permissions|tool-activity]",
					"warning",
				);
				return;
			}
			let entry: string;
			try {
				entry = runtime.usesNativeCli ? `${runtime.nativeCliCommand()} acp` : resolveAntigravityAcpEntry();
			} catch (error) {
				entry = error instanceof Error ? error.message : String(error);
			}
			const snapshot = await runtime.snapshot(verbose);
			let runtimeInfo: string[];
			if (runtime.usesNativeCli) {
				runtimeInfo = [
					`Runtime: native agy CLI (externally managed); ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
					`Antigravity server: ${entry}`,
					"Authentication: managed by agy (not checked)",
				];
			} else {
				const auth = runtime.inspectLocalAuth();
				const setup = inspectRuntimeSetup();
				const update = await checkAntigravityAcpUpdate().catch(() => undefined);
				runtimeInfo = [
					`Runtime: installed=${setup.installedVersion ?? "external/unknown"} approved=${update?.approvedVersion ?? setup.approvedVersion} registry=${update?.latestVersion ?? "unavailable"} updates=${setup.updateMode}; ACP SDK ${ACP_SDK_VERSION}, protocol ${ACP_PROTOCOL_VERSION}`,
					`Antigravity server: ${entry}`,
					`Authentication: ${auth.status}${auth.authType ? ` (${auth.authType})` : ""}`,
					`Credential storage (preflight): ${describeCredentialStorage({ env: providerAcpEnvironment() })}`,
				];
			}
			ctx.ui.notify(
				[
					`Antigravity ACP provider ${PACKAGE_VERSION}`,
					...runtimeInfo,
					`Requested permission mode: ${permissionModeLabel(snapshot.permissionMode)}`,
					`Tool activity mode: ${snapshot.toolActivityMode}`,
					`Active bindings: ${snapshot.bindings}`,
					...(snapshot.sharedProcess
						? [
								`Shared processes: max ${snapshot.maxSessionsPerProcess} per process`,
								...snapshot.sharedProcesses.map((item) =>
									`• pid=${item.pid ?? "?"} generation=${item.generation} sessions=${item.sessions} created=${item.created} draining=${item.draining} unknownUpdates=${item.unknownSessionUpdates}`),
							]
						: []),
					formatMetrics(snapshot.metrics),
					...snapshot.processes.flatMap((item) => [
						`• pid=${item.pid ?? "?"} generation=${item.generation} model=${item.modelId} confirmedMode=${item.confirmedPermissionMode} acpMode=${item.confirmedAcpModeId} alive=${item.alive} restored=${item.restored} agent=${item.agentVersion ?? "?"} mcpHttp=${item.mcpHttp} permission=${item.waitingForPermission} tools=${item.waitingForTools} ignoredStdoutNoise=${item.ignoredStdoutNoiseLines}`,
						`  omitted Pi tools: ${item.omittedTools.length ? item.omittedTools.map((tool) => `${tool.name} (${tool.reason})`).join("; ") : "none"}`,
						...(verbose && item.stderrTail ? [`  stderr (redacted): ${item.stderrTail}`] : []),
						...(item.diagnosticsPath ? [`  diagnostics: ${item.diagnosticsPath}`] : []),
					]),
				].join("\n"),
				"info",
			);
		},
	};
	pi.registerCommand("antigravity-acp", commandDefinition);
	pi.registerCommand("gemini-acp", {
		...commandDefinition,
		description: "Deprecated alias for /antigravity-acp",
	});

	let updateCheckGeneration = 0;
	pi.on("session_start", (_event, ctx) => {
		const generation = ++updateCheckGeneration;
		syncHelperTools(ctx.model?.provider);
		modelRegistry = ctx.modelRegistry;
		runtime.setSessionCwd(ctx.sessionManager.getSessionId(), ctx.cwd);
		// The name alone does not say which bash runs: an extension can replace it with other units.
		runtime.setSessionBuiltinTools(ctx.sessionManager.getSessionId(), (name) => {
			try {
				return pi.getAllTools().some((tool) => tool.name === name && tool.sourceInfo?.path === `builtin:${name}`);
			} catch {
				return false;
			}
		});
		if (runtime.usesNativeCli || loadConfig().runtimeUpdates !== "notify") return;
		// Pi awaits session_start before accepting input. This advisory check can use the network.
		void checkAntigravityAcpUpdate().then((update) => {
			if (generation !== updateCheckGeneration) return;
			if (update.approvalPending) {
				ctx.ui.notify(
					`Antigravity ACP ${update.latestVersion} is published but is still awaiting a signed runtime manifest.`,
					"warning",
				);
			} else if (update.updateAvailable) {
				ctx.ui.notify(
					update.managed
						? `Antigravity ACP ${update.approvedVersion} is available. Run /antigravity-acp update.`
						: `Antigravity ACP ${update.approvedVersion} is available, but the selected external runtime must be updated manually.`,
					"info",
				);
			}
		}).catch(() => {
			// Failed advisory checks must not affect the session.
		});
	});

	pi.on("model_select", (event) => syncHelperTools(event.model.provider));
	pi.on("before_agent_start", (event, ctx) => {
		// Reconcile active tools changed via setActiveTools() as well as direct selectedTools edits.
		syncHelperTools(ctx.model?.provider);
		const options = event.systemPromptOptions;
		if (options?.selectedTools) {
			options.selectedTools = helperLoadout(options.selectedTools, ctx.model?.provider);
		}
	});

	pi.on("turn_end", (_event, ctx) => {
		const omitted = runtime.takeNewToolOmissions(ctx.sessionManager.getSessionId());
		if (omitted.length === 0) return;
		ctx.ui.notify(omitted.map((tool) => `Antigravity cannot use Pi tool ${tool.name}: ${tool.reason}`).join("\n"), "warning");
	});

	pi.on("session_shutdown", async (event, ctx) => {
		++updateCheckGeneration;
		unsubscribeQuota();
		await runtime.closeSession(ctx.sessionManager.getSessionId());
		await releaseSharedRuntime(shared, event.reason);
	});
}

function formatMetrics(metrics: {
	totals: {
		turns: number;
		input: number;
		output: number;
		reasoning: number;
		cacheRead: number;
		cacheWrite: number;
	};
	latestQuota?: { remaining?: number; limit?: number; resetAt?: string; tier?: string; model?: string };
}): string {
	const totalTokens =
		metrics.totals.input +
		metrics.totals.output +
		metrics.totals.cacheRead +
		metrics.totals.cacheWrite;
	const quota = metrics.latestQuota;
	return [
		`Usage this process: turns=${metrics.totals.turns} tokens=${totalTokens} input=${metrics.totals.input} output=${metrics.totals.output} reasoning=${metrics.totals.reasoning} cacheRead=${metrics.totals.cacheRead}`,
		...(quota
			? [`Latest quota: remaining=${quota.remaining ?? "unknown"}/${quota.limit ?? "unknown"} reset=${quota.resetAt ?? "unknown"} tier=${quota.tier ?? "unknown"} model=${quota.model ?? "unknown"}`]
			: []),
	].join("\n");
}

function formatQuota(snapshot: AntigravityQuotaSnapshot): string {
	return [
		"Antigravity quota:",
		...snapshot.groups.map((group) => `  ${group.displayName}: ${group.buckets.length
			? group.buckets.map((bucket) => `${bucket.window} ${Math.round(bucket.remainingFraction * 100)}%${bucket.resetTime ? ` (resets ${bucket.resetTime})` : ""}`).join(", ")
			: "no percentage limits reported"}`),
	].join("\n");
}
