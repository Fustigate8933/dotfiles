import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";

const factories = {
	read: createReadToolDefinition,
	bash: createBashToolDefinition,
	edit: createEditToolDefinition,
	write: createWriteToolDefinition,
	find: createFindToolDefinition,
	grep: createGrepToolDefinition,
	ls: createLsToolDefinition,
};

// Empty component that renders nothing (0 lines) to suppress tool blocks
const EMPTY_COMPONENT: Component = {
	render() {
		return [];
	},
	invalidate() {},
};

// Saved hidden state, shared by all Pi sessions. Lives in the agent home (gitignored there).
const STATE_FILE = "toggle-tools-state.json";

const statePath = () => join(getAgentDir(), STATE_FILE);

// Missing file means visible. Corrupt or unreadable file also means visible, with a problem message.
const readHidden = (): { hidden: boolean; problem?: string } => {
	let raw: string;
	try {
		raw = readFileSync(statePath(), "utf8");
	} catch (err: any) {
		if (err?.code === "ENOENT") return { hidden: false };
		return { hidden: false, problem: `toggle-tools: cannot read ${statePath()}, showing tools` };
	}
	try {
		const data = JSON.parse(raw);
		if (typeof data?.hidden === "boolean") return { hidden: data.hidden };
	} catch {
		// Handled below as corrupt.
	}
	return { hidden: false, problem: `toggle-tools: ${statePath()} is corrupt, showing tools` };
};

// Each problem kind is reported at most once per extension load. Write failures never throw.
const warned = new Set<string>();
const warnOnce = (ctx: any, key: string, message: string) => {
	if (warned.has(key)) return;
	warned.add(key);
	ctx?.ui?.notify?.(message, "warning");
};

const writeHidden = (value: boolean, ctx: any) => {
	const file = statePath();
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(tmp, `${JSON.stringify({ hidden: value })}\n`);
		renameSync(tmp, file);
	} catch (err: any) {
		try {
			unlinkSync(tmp);
		} catch {
			// No temp file was left behind.
		}
		warnOnce(ctx, "write", `toggle-tools: cannot save state to ${file}: ${err?.message ?? err}`);
	}
};

/**
 * `/toggle-tools` hides or shows tool call/result blocks and assistant thinking
 * in the transcript. Execution and model context are unchanged. Only display changes.
 *
 *   /toggle-tools          toggle
 *   /toggle-tools hide     hide
 *   /toggle-tools show     show
 *
 * Each built-in tool is re-registered under its own name. The original
 * definition supplies execution and, when shown, its own renderers.
 */
export default function (pi: ExtensionAPI) {
	let hidden = false;
	const cwd = process.cwd();

	// Footer status key for verbosity indicator
	const FOOTER_KEY = "toggle-tools-verbosity";

	// Update footer status with current verbosity state
	const updateFooter = (ctx: any) => {
		if (!ctx?.ui) return;
		const status = hidden ? "hidden" : "visible";
		ctx.ui.setStatus(FOOTER_KEY, `[${status}]`);
	};

	// Clean up footer status when session ends
	const cleanupFooter = (ctx: any) => {
		if (!ctx?.ui) return;
		ctx.ui.setStatus(FOOTER_KEY, undefined);
	};

	// Update thinking label based on hidden state
	const updateThinkingLabel = (ctx: any) => {
		if (!ctx?.ui?.setHiddenThinkingLabel) return;
		if (hidden) {
			ctx.ui.setHiddenThinkingLabel(""); // Empty string suppresses the label
		} else {
			ctx.ui.setHiddenThinkingLabel(); // Reset to default
		}
	};

	// Apply initial state when session starts
	pi.on("session_start", async (_event, ctx) => {
		const saved = readHidden();
		hidden = saved.hidden;
		if (saved.problem) warnOnce(ctx, "read", saved.problem);
		updateFooter(ctx);
		updateThinkingLabel(ctx);
	});

	// Clean up footer when session ends
	pi.on("session_end", async (_event, ctx) => {
		cleanupFooter(ctx);
	});

	for (const make of Object.values(factories)) {
		// The factory's type is not checked here. Its renderer fields are read below.
		const base: any = make(cwd);
		pi.registerTool({
			...base,
			renderShell: "self" as const, // Use self render shell for proper 0-line handling
			renderCall(args: any, theme: any, context: any) {
				if (hidden) return EMPTY_COMPONENT; // Return empty component to suppress spacer/container
				if (base.renderCall) return base.renderCall(args, theme, context);
				return new Text(theme.fg("toolTitle", base.name), 0, 0);
			},
			renderResult(result: any, options: any, theme: any, context: any) {
				if (hidden) return EMPTY_COMPONENT; // Return empty component to suppress spacer/container
				if (base.renderResult) return base.renderResult(result, options, theme, context);
				const text = result.content?.find((c: any) => c.type === "text")?.text ?? "";
				return new Text(theme.fg("toolOutput", text), 0, 0);
			},
		});
	}

	// Hide additional tool rows that this extension does not own (e.g. ctx_*, context-mode
	// tools). registerToolRenderer wraps any tool's renderers by name without re-registering
	// the tool, so it does not contend for ownership. When hidden, return the empty component;
	// otherwise defer to whatever the owning extension / built-in would draw via next().
	const hideByName = (toolName: string): boolean =>
		hidden && (toolName.startsWith("ctx_") || toolName in factories);
	pi.registerToolRenderer((toolName, next) => {
		if (!hideByName(toolName)) return next();
		return {
			renderCall: () => EMPTY_COMPONENT,
			renderResult: () => EMPTY_COMPONENT,
		};
	});

	// Blank assistant thinking while hidden. Display-only: the session and model context keep the text.
	pi.registerMarkdownTransformer(
		(markdown) => (hidden ? "" : markdown),
		{ messageTypes: ["assistant-thinking"] },
	);

	// Update thinking label when toggle is called
	const updateState = (newHidden: boolean, ctx: any) => {
		hidden = newHidden;
		writeHidden(hidden, ctx);
		updateThinkingLabel(ctx);
		updateFooter(ctx);
		ctx.ui.notify(`Tool blocks and thinking ${hidden ? "hidden" : "shown"}`, "info");
	};

	pi.registerCommand("toggle-tools", {
		description: "Hide or show tool blocks and thinking. Usage: /toggle-tools [hide|show]",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "hide") updateState(true, ctx);
			else if (arg === "show") updateState(false, ctx);
			else updateState(!hidden, ctx);
		},
	});
}
