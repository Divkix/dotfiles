/**
 * Auto Session Title Extension
 *
 * Automatically names interactive Pi sessions from the first user prompt using
 * the model specified by `PI_TITLE_MODEL` (`provider/model-id`), falling back
 * to the active model if unset or unavailable.
 * Uses Pi's native session name (`pi.setSessionName`), so Pi automatically updates
 * the terminal title (`π - <name> - <cwd>`), footer, and `/resume` picker.
 *
 * Command:
 *   /retitle   Regenerate the session title from the conversation so far
 */

import type { Api, Model, UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_PROMPT_CHARS = 2_000;
const MAX_TITLE_CHARS = 55;

const SYSTEM_PROMPT = [
	"Generate a concise terminal tab title summarizing the user's request.",
	"Rules:",
	"- Output ONLY the title text — no quotes, markdown, numbering, emojis, or prefixes like 'Title:'.",
	"- 3 to 7 words, under 50 characters, plain sentence case, no trailing punctuation.",
	"- Focus on the concrete task or topic (e.g. 'Fix RBAC middleware test failures').",
	"- Do not include the repository or directory name.",
].join("\n");

function resolveTitleModel(ctx: ExtensionContext): Model<Api> | undefined {
	const override = process.env.PI_TITLE_MODEL?.trim();
	if (override) {
		const slash = override.indexOf("/");
		if (slash > 0 && slash < override.length - 1) {
			const preferred = ctx.modelRegistry.find(override.slice(0, slash), override.slice(slash + 1));
			if (preferred && ctx.modelRegistry.hasConfiguredAuth(preferred)) {
				return preferred;
			}
		}
	}
	if (ctx.model && ctx.modelRegistry.hasConfiguredAuth(ctx.model)) {
		return ctx.model;
	}
	return undefined;
}

function sanitizeTitle(raw: string): string | undefined {
	const firstLine = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (!firstLine) return undefined;

	let title = firstLine
		.replace(/^#+\s*/, "")
		.replace(/^(?:title|session(?:\s+name)?)\s*:\s*/i, "")
		.replace(/^\*+|\*+$/g, "")
		.replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, "")
		.replace(/\s+/g, " ")
		.replace(/[.!?:;,\-–—]+$/, "")
		.trim();

	if (!title) return undefined;

	if (title.length > MAX_TITLE_CHARS) {
		const slice = title.slice(0, MAX_TITLE_CHARS);
		const lastSpace = slice.lastIndexOf(" ");
		title = (lastSpace > 20 ? slice.slice(0, lastSpace) : slice).trim();
	}

	return title || undefined;
}

function extractUserTextFromBranch(branch: readonly SessionEntry[], extraPrompt?: string): string {
	const userTexts: string[] = [];
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const content = entry.message.content;
		let text = "";
		if (typeof content === "string") {
			text = content.trim();
		} else if (Array.isArray(content)) {
			text = content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n")
				.trim();
		}
		if (text) userTexts.push(text);
	}

	const trimmedExtra = extraPrompt?.trim();
	if (trimmedExtra && userTexts[userTexts.length - 1] !== trimmedExtra) {
		userTexts.push(trimmedExtra);
	}

	if (userTexts.length === 0) return "";
	if (userTexts.length === 1) return userTexts[0]!.slice(0, MAX_PROMPT_CHARS);

	// Keep the opening intent plus the most recent turns for long sessions.
	const selected = userTexts.length <= 4 ? userTexts : [userTexts[0]!, ...userTexts.slice(-3)];
	return selected
		.map((text, idx) => `[Message ${idx + 1}]\n${text.slice(0, 600)}`)
		.join("\n\n")
		.slice(0, MAX_PROMPT_CHARS);
}

async function generateTitle(
	ctx: ExtensionContext,
	promptText: string,
	signal: AbortSignal,
): Promise<string | undefined> {
	const model = resolveTitleModel(ctx);
	if (!model) return undefined;

	const timeoutController = new AbortController();
	const timer = setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS);
	const combinedSignal = AbortSignal.any([signal, timeoutController.signal]);

	try {
		const userMessage: UserMessage = {
			role: "user",
			content: [
				{
					type: "text",
					text: `User request:\n${promptText.slice(0, MAX_PROMPT_CHARS)}`,
				},
			],
			timestamp: Date.now(),
		};

		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt: SYSTEM_PROMPT,
				messages: [userMessage],
			},
			{
				signal: combinedSignal,
				cacheRetention: "none",
				disableContinuation: true,
			},
		);

		const response = await stream.result();
		if (response.stopReason === "aborted" || response.stopReason === "error") {
			return undefined;
		}

		const text = response.content
			.filter((part): part is { type: "text"; text: string } => part.type === "text")
			.map((part) => part.text)
			.join("\n");

		return sanitizeTitle(text);
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export default function (pi: ExtensionAPI) {
	let attempted = false;
	let inFlight: AbortController | null = null;

	const cancelInFlight = () => {
		if (inFlight) {
			inFlight.abort();
			inFlight = null;
		}
	};

	const resetForSession = () => {
		cancelInFlight();
		attempted = Boolean(pi.getSessionName());
	};

	pi.on("session_start", () => {
		resetForSession();
	});

	pi.on("session_shutdown", () => {
		cancelInFlight();
	});

	pi.on("session_info_changed", (event) => {
		if (event.name) {
			attempted = true;
			cancelInFlight();
		}
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.mode !== "tui") return;
		if (event.messageType !== "user") return;
		if (attempted || pi.getSessionName()) return;

		const promptText = extractUserTextFromBranch(ctx.sessionManager.getBranch(), event.prompt);
		if (!promptText) return;

		attempted = true;
		const targetSessionId = ctx.sessionManager.getSessionId();
		const controller = new AbortController();
		inFlight = controller;

		void generateTitle(ctx, promptText, controller.signal)
			.then((title) => {
				if (inFlight === controller) inFlight = null;
				if (!title || controller.signal.aborted) return;
				if (ctx.sessionManager.getSessionId() !== targetSessionId) return;
				if (pi.getSessionName()) return;
				pi.setSessionName(title);
			})
			.catch(() => {
				if (inFlight === controller) inFlight = null;
			});
	});

	pi.registerCommand("retitle", {
		description: "Generate (or regenerate) the session title from the conversation",
		handler: async (_args, ctx) => {
			const conversationText = extractUserTextFromBranch(ctx.sessionManager.getBranch());
			if (!conversationText) {
				if (ctx.hasUI) ctx.ui.notify("No user messages yet to generate a title from", "warning");
				return;
			}

			cancelInFlight();
			const controller = new AbortController();
			inFlight = controller;

			if (ctx.hasUI) ctx.ui.notify("Generating session title…", "info");

			try {
				const title = await generateTitle(ctx, conversationText, controller.signal);
				if (inFlight === controller) inFlight = null;
				if (controller.signal.aborted) return;

				if (!title) {
					if (ctx.hasUI) ctx.ui.notify("Could not generate session title", "warning");
					return;
				}

				attempted = true;
				pi.setSessionName(title);
				if (ctx.hasUI) ctx.ui.notify(`Session named: ${title}`, "info");
			} finally {
				if (inFlight === controller) inFlight = null;
			}
		},
	});
}
