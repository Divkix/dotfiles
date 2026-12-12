/**
 * /btw — Ephemeral side-thread questions for Pi
 *
 * Ask quick side questions against the current conversation without polluting
 * the main session history or interrupting a running agent turn.
 *
 * Usage:
 *   /btw <question>   Start a new side thread with current session context
 *   /btw              Reopen the overlay with your session's side threads
 *
 * Keys inside the overlay:
 *   ← / h / Tab       Move focus to the thread list on the left
 *   → / l / Enter     Move focus from the thread list to the conversation
 *   ↑/↓ j/k PgUp/PgDn Scroll the focused pane (thread list or conversation)
 *   f / Enter (chat)  Ask a follow-up in the selected side thread
 *   n                 Start a new side thread (re-snapshots main context)
 *   d (in list)       Delete the selected side thread
 *   c (in chat)       Copy the latest answer to clipboard
 *   i (in chat)       Insert the latest answer into the main editor & close
 *   Esc               Abort streaming, exit follow-up input, or close overlay
 */

import type { AssistantMessage, Message, ThinkingLevel } from "@earendil-works/pi-ai";
import {
	convertToLlm,
	copyToClipboard,
	type ExtensionAPI,
	type ExtensionCommandContext,
	getMarkdownTheme,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Input,
	Markdown,
	matchesKey,
	truncateToWidth,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const MAX_THREADS_PER_SESSION = 20;
const MAX_CONTEXT_CHARS = 100_000;
const MAX_TOOL_ARGS_CHARS = 300;
const MAX_TOOL_RESULT_CHARS = 2_000;
const MIN_SPLIT_INNER_WIDTH = 60;
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

type FocusPane = "list" | "chat";

interface SideTurn {
	question: string;
	answer: string;
	thinking: boolean;
	status: "streaming" | "done" | "cancelled" | "error";
	errorMessage?: string;
}

interface SideThread {
	id: number;
	createdAt: number;
	modelLabel: string;
	systemPrompt: string;
	turns: SideTurn[];
	/** Clean alternating user/assistant turns for multi-turn follow-ups. */
	messages: Message[];
}

interface TurnRenderCache {
	answer: string;
	width: number;
	lines: readonly string[];
}

function truncateText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function extractTextFromContent(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";

	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const item = block as {
			type?: string;
			text?: string;
			name?: string;
			arguments?: unknown;
		};
		if (item.type === "text" && typeof item.text === "string") {
			parts.push(item.text);
		} else if (item.type === "image") {
			parts.push("[image]");
		} else if (item.type === "toolCall" && typeof item.name === "string") {
			let argsText = "";
			try {
				argsText = item.arguments ? JSON.stringify(item.arguments) : "";
			} catch {
				argsText = "[unserializable args]";
			}
			parts.push(`[Tool call: ${item.name}(${truncateText(argsText, MAX_TOOL_ARGS_CHARS)})]`);
		}
	}
	return parts.join("\n").trim();
}

function buildConversationSnapshot(ctx: ExtensionCommandContext): string {
	const projection = ctx.sessionManager.buildSessionProjection();
	const llmMessages = convertToLlm(projection.messages);
	const blocks: string[] = [];

	for (const msg of llmMessages) {
		if (msg.role === "user") {
			const text = extractTextFromContent(msg.content);
			if (text) blocks.push(`User:\n${text}`);
		} else if (msg.role === "assistant") {
			const text = extractTextFromContent(msg.content);
			if (text) blocks.push(`Assistant:\n${text}`);
		} else if (msg.role === "toolResult") {
			const text = extractTextFromContent(msg.content);
			const label = msg.isError ? `Tool result (${msg.toolName}, error)` : `Tool result (${msg.toolName})`;
			if (text) {
				blocks.push(`${label}:\n${truncateText(text, MAX_TOOL_RESULT_CHARS)}`);
			}
		}
	}

	if (blocks.length === 0) return "";

	let total = 0;
	const kept: string[] = [];
	for (let i = blocks.length - 1; i >= 0; i--) {
		const block = blocks[i]!;
		const cost = block.length + 2;
		if (kept.length > 0 && total + cost > MAX_CONTEXT_CHARS) {
			break;
		}
		kept.push(block);
		total += cost;
	}
	kept.reverse();

	if (kept.length < blocks.length) {
		kept.unshift(`[... ${blocks.length - kept.length} earlier messages omitted ...]`);
	}

	return kept.join("\n\n");
}

function buildBtwSystemPrompt(ctx: ExtensionCommandContext): string {
	const cwd = ctx.sessionManager.getCwd();
	const snapshot = buildConversationSnapshot(ctx);

	const header = [
		"You are answering an ephemeral side question (/btw) from the user while they work in a coding session.",
		"Rules:",
		"- Answer directly, accurately, and concisely.",
		"- You do NOT have tools and cannot read files, edit code, or run commands.",
		"- Base your answer on the provided main-session context and your general knowledge.",
		"- If answering requires inspecting files or running commands not shown in the context, state that briefly.",
		`Working directory: ${cwd}`,
	].join("\n");

	if (!snapshot) return header;

	return `${header}\n\n<main_session_context>\n${snapshot}\n</main_session_context>`;
}

function pickReasoningLevel(ctx: ExtensionCommandContext): ThinkingLevel | undefined {
	const model = ctx.model;
	if (!model?.reasoning) return undefined;
	if (ctx.thinkingLevel === "off") return undefined;
	const preferred: ThinkingLevel[] = ["low", "minimal", "medium"];
	for (const level of preferred) {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped !== null) return level;
	}
	return ctx.thinkingLevel;
}

function padLine(line: string, targetWidth: number): string {
	const truncated = truncateToWidth(line, targetWidth);
	const vis = visibleWidth(truncated);
	if (vis >= targetWidth) return truncated;
	return truncated + " ".repeat(targetWidth - vis);
}

function threadTitle(thread: SideThread): string {
	const first = thread.turns[0]?.question;
	if (!first) return "New thread";
	return first.replace(/\s+/g, " ").trim() || "New thread";
}

class BtwOverlay implements Component, Focusable {
	private _focused = false;
	private readonly input: Input;
	private mdTheme = getMarkdownTheme();
	private readonly markdownCache = new Map<SideTurn, TurnRenderCache>();

	private focusPane: FocusPane = "chat";
	private composing: boolean;
	private listScrollTop = 0;
	private lastListViewportHeight = 10;
	private scrollTop = 0;
	private maxScrollTop = 0;
	private lastChatViewportHeight = 12;
	private followTail = true;

	// Layout metrics cached from last render for mouse hit-testing & narrow-mode fallback.
	private lastShowSidebar = true;
	private lastLeftPaneWidth = 24;

	private abortController: AbortController | null = null;
	private streaming = false;
	private spinnerFrame = 0;
	private spinnerTimer: ReturnType<typeof setInterval> | null = null;

	private toastText: string | null = null;
	private toastTimer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly ctx: ExtensionCommandContext,
		private readonly threads: SideThread[],
		private threadIndex: number,
		private readonly createThread: () => SideThread,
		private readonly done: () => void,
		initialQuestion?: string,
	) {
		this.input = new Input({
			prompt: "› ",
			placeholder: "Ask a follow-up…",
			placeholderStyle: (text) => this.theme.fg("dim", text),
		});

		this.input.onSubmit = (raw) => {
			const question = raw.trim();
			if (!question) return;
			this.input.setValue("");
			this.composing = false;
			this.focusPane = "chat";
			this.syncInputFocus();
			void this.ask(question);
		};

		this.input.onEscape = () => {
			this.input.setValue("");
			const current = this.currentThread();
			if (current.turns.length === 0) {
				if (this.threads.length > 1) {
					// Discard the empty draft thread and return to the previous thread.
					this.threads.splice(this.threadIndex, 1);
					this.threadIndex = Math.min(this.threadIndex, this.threads.length - 1);
					this.composing = false;
					this.focusPane = "chat";
					this.scrollTop = 0;
					this.followTail = true;
					this.syncInputFocus();
					this.tui.requestRender();
					return;
				}
				this.close();
				return;
			}
			this.composing = false;
			this.syncInputFocus();
			this.tui.requestRender();
		};

		if (initialQuestion) {
			this.composing = false;
			void this.ask(initialQuestion);
		} else {
			this.composing = this.currentThread().turns.length === 0;
		}
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.syncInputFocus();
	}

	private syncInputFocus(): void {
		this.input.focused = this._focused && this.composing;
	}

	private currentThread(): SideThread {
		return this.threads[this.threadIndex]!;
	}

	private selectThread(index: number): void {
		const clamped = Math.max(0, Math.min(this.threads.length - 1, index));
		if (clamped === this.threadIndex) return;
		this.threadIndex = clamped;
		this.scrollTop = 0;
		this.followTail = true;
		this.ensureSelectedVisible(this.lastListViewportHeight);
		this.tui.requestRender();
	}

	private ensureSelectedVisible(viewportHeight: number): void {
		const maxListScroll = Math.max(0, this.threads.length - viewportHeight);
		if (this.threadIndex < this.listScrollTop) {
			this.listScrollTop = this.threadIndex;
		} else if (this.threadIndex >= this.listScrollTop + viewportHeight) {
			this.listScrollTop = this.threadIndex - viewportHeight + 1;
		}
		this.listScrollTop = Math.max(0, Math.min(this.listScrollTop, maxListScroll));
	}

	private startNewThread(): void {
		const fresh = this.createThread();
		this.threads.unshift(fresh);
		while (this.threads.length > MAX_THREADS_PER_SESSION) {
			this.threads.pop();
		}
		this.threadIndex = 0;
		this.listScrollTop = 0;
		this.scrollTop = 0;
		this.followTail = true;
		this.focusPane = "chat";
		this.composing = true;
		this.syncInputFocus();
		this.tui.requestRender();
	}

	private deleteSelectedThread(): void {
		if (this.streaming) return;
		this.threads.splice(this.threadIndex, 1);
		if (this.threads.length === 0) {
			this.threads.push(this.createThread());
			this.threadIndex = 0;
			this.listScrollTop = 0;
			this.focusPane = "chat";
			this.composing = true;
			this.syncInputFocus();
		} else {
			this.threadIndex = Math.min(this.threadIndex, this.threads.length - 1);
			this.ensureSelectedVisible(this.lastListViewportHeight);
		}
		this.scrollTop = 0;
		this.followTail = true;
		this.tui.requestRender();
	}

	private setToast(message: string): void {
		if (this.toastTimer) clearTimeout(this.toastTimer);
		this.toastText = message;
		this.toastTimer = setTimeout(() => {
			this.toastText = null;
			this.toastTimer = null;
			if (!this.disposed) this.tui.requestRender();
		}, 2000);
		this.tui.requestRender();
	}

	private startSpinner(): void {
		if (this.spinnerTimer) return;
		this.spinnerTimer = setInterval(() => {
			this.spinnerFrame = (this.spinnerFrame + 1) % SPINNER_FRAMES.length;
			if (!this.disposed) this.tui.requestRender();
		}, 80);
	}

	private stopSpinner(): void {
		if (!this.spinnerTimer) return;
		clearInterval(this.spinnerTimer);
		this.spinnerTimer = null;
	}

	private abortStream(): void {
		if (this.abortController) {
			this.abortController.abort();
			this.abortController = null;
		}
	}

	private close(): void {
		this.abortStream();
		this.dispose();
		this.done();
	}

	private latestAnswer(): string | undefined {
		const turns = this.currentThread().turns;
		for (let i = turns.length - 1; i >= 0; i--) {
			const text = turns[i]!.answer.trim();
			if (text) return text;
		}
		return undefined;
	}

	private async ask(question: string): Promise<void> {
		if (this.streaming) return;
		const model = this.ctx.model;
		if (!model) {
			this.setToast("No active model selected");
			return;
		}

		const thread = this.currentThread();
		thread.modelLabel = model.id;

		const turn: SideTurn = {
			question,
			answer: "",
			thinking: false,
			status: "streaming",
		};
		thread.turns.push(turn);

		const userMessage: Message = {
			role: "user",
			content: [{ type: "text", text: question }],
			timestamp: Date.now(),
		};

		const requestMessages: Message[] = [...thread.messages, userMessage];

		this.streaming = true;
		this.focusPane = "chat";
		this.followTail = true;
		const controller = new AbortController();
		this.abortController = controller;
		this.startSpinner();
		this.tui.requestRender();

		try {
			const reasoning = pickReasoningLevel(this.ctx);
			const stream = this.ctx.modelRegistry.streamSimple(
				model,
				{
					systemPrompt: thread.systemPrompt,
					messages: requestMessages,
				},
				{
					signal: controller.signal,
					...(reasoning ? { reasoning } : {}),
				},
			);

			let finalMessage: AssistantMessage | undefined;

			for await (const event of stream) {
				if (this.disposed) break;

				switch (event.type) {
					case "thinking_start":
					case "thinking_delta":
						if (!turn.answer) {
							turn.thinking = true;
							this.tui.requestRender();
						}
						break;
					case "text_delta":
						turn.thinking = false;
						turn.answer += event.delta;
						this.tui.requestRender();
						break;
					case "done":
						finalMessage = event.message;
						break;
					case "error":
						if (event.reason === "aborted" || controller.signal.aborted) {
							turn.status = "cancelled";
						} else {
							turn.status = "error";
							turn.errorMessage = event.error.errorMessage || "Model request failed";
						}
						break;
				}
			}

			if (turn.status === "streaming") {
				if (controller.signal.aborted) {
					turn.status = "cancelled";
				} else {
					turn.status = "done";
				}
			}

			if (turn.status === "done") {
				if (!turn.answer && finalMessage) {
					turn.answer = extractTextFromContent(finalMessage.content);
				}
				if (finalMessage) {
					thread.messages.push(userMessage, finalMessage);
				} else if (turn.answer) {
					thread.messages.push(userMessage, {
						role: "assistant",
						content: [{ type: "text", text: turn.answer }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: Date.now(),
					});
				}
			}
		} catch (err) {
			if (controller.signal.aborted) {
				turn.status = "cancelled";
			} else {
				turn.status = "error";
				turn.errorMessage = err instanceof Error ? err.message : String(err);
			}
		} finally {
			this.streaming = false;
			if (this.abortController === controller) {
				this.abortController = null;
			}
			this.stopSpinner();
			if (!this.disposed) this.tui.requestRender();
		}
	}

	private scrollChatBy(delta: number): void {
		const next = Math.max(0, Math.min(this.maxScrollTop, this.scrollTop + delta));
		this.scrollTop = next;
		this.followTail = next >= this.maxScrollTop;
		this.tui.requestRender();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		const inSidebar = this.lastShowSidebar && event.x >= 1 && event.x <= this.lastLeftPaneWidth;

		if (event.type === "wheel" && event.wheelDelta) {
			if (inSidebar && !this.streaming && !this.composing) {
				const step = event.wheelDelta > 0 ? 1 : -1;
				this.selectThread(this.threadIndex + step);
				return { handled: true, render: true };
			}
			this.scrollChatBy(event.wheelDelta);
			return { handled: true, render: true };
		}

		if (event.type === "click" || event.type === "press") {
			if (inSidebar && !this.streaming && !this.composing) {
				const rowInList = event.y - 3; // rows 0..2 are top border, header, divider
				if (rowInList >= 0 && rowInList < this.lastListViewportHeight) {
					const idx = this.listScrollTop + rowInList;
					if (idx >= 0 && idx < this.threads.length) {
						if (idx === this.threadIndex && this.focusPane === "list") {
							this.focusPane = "chat";
						} else {
							this.focusPane = "list";
							this.selectThread(idx);
						}
						this.tui.requestRender();
						return { handled: true, render: true };
					}
				}
				this.focusPane = "list";
				this.tui.requestRender();
				return { handled: true, render: true };
			}
			if (!inSidebar && this.focusPane === "list") {
				this.focusPane = "chat";
				this.tui.requestRender();
				return { handled: true, render: true };
			}
		}

		return undefined;
	}

	handleInput(data: string): void {
		if (this.composing) {
			if (matchesKey(data, "ctrl+c")) {
				this.close();
				return;
			}
			this.input.handleInput(data);
			this.tui.requestRender();
			return;
		}

		// Escape or Ctrl+C: abort stream if running, otherwise close overlay.
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (this.streaming) {
				this.abortStream();
				this.tui.requestRender();
				return;
			}
			this.close();
			return;
		}

		// While streaming, stay in chat pane and allow scrolling only.
		if (this.streaming) {
			if (matchesKey(data, "up") || matchesKey(data, "k")) this.scrollChatBy(-1);
			else if (matchesKey(data, "down") || matchesKey(data, "j")) this.scrollChatBy(1);
			else if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
				this.scrollChatBy(-Math.max(3, Math.floor(this.lastChatViewportHeight / 2)));
			} else if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
				this.scrollChatBy(Math.max(3, Math.floor(this.lastChatViewportHeight / 2)));
			} else if (matchesKey(data, "home") || matchesKey(data, "g")) {
				this.scrollTop = 0;
				this.followTail = false;
				this.tui.requestRender();
			} else if (matchesKey(data, "end") || matchesKey(data, "shift+g")) {
				this.scrollTop = this.maxScrollTop;
				this.followTail = true;
				this.tui.requestRender();
			}
			return;
		}

		// Pane switching with Tab when sidebar is visible.
		if (matchesKey(data, "tab") && this.lastShowSidebar) {
			this.focusPane = this.focusPane === "list" ? "chat" : "list";
			this.tui.requestRender();
			return;
		}

		if (this.focusPane === "list" && this.lastShowSidebar) {
			this.handleListInput(data);
			return;
		}

		this.handleChatInput(data);
	}

	private handleListInput(data: string): void {
		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.selectThread(this.threadIndex - 1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.selectThread(this.threadIndex + 1);
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.selectThread(this.threadIndex - Math.max(3, Math.floor(this.lastListViewportHeight / 2)));
			return;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.selectThread(this.threadIndex + Math.max(3, Math.floor(this.lastListViewportHeight / 2)));
			return;
		}
		if (matchesKey(data, "home") || matchesKey(data, "g")) {
			this.selectThread(0);
			return;
		}
		if (matchesKey(data, "end") || matchesKey(data, "shift+g")) {
			this.selectThread(this.threads.length - 1);
			return;
		}
		if (matchesKey(data, "right") || matchesKey(data, "l") || matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.focusPane = "chat";
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "f")) {
			this.focusPane = "chat";
			this.composing = true;
			this.followTail = true;
			this.syncInputFocus();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "n")) {
			this.startNewThread();
			return;
		}
		if (matchesKey(data, "d") || matchesKey(data, "backspace") || matchesKey(data, "delete")) {
			this.deleteSelectedThread();
		}
	}

	private handleChatInput(data: string): void {
		if ((matchesKey(data, "left") || matchesKey(data, "h")) && this.lastShowSidebar) {
			this.focusPane = "list";
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "up") || matchesKey(data, "k")) {
			this.scrollChatBy(-1);
			return;
		}
		if (matchesKey(data, "down") || matchesKey(data, "j")) {
			this.scrollChatBy(1);
			return;
		}
		if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) {
			this.scrollChatBy(-Math.max(3, Math.floor(this.lastChatViewportHeight / 2)));
			return;
		}
		if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) {
			this.scrollChatBy(Math.max(3, Math.floor(this.lastChatViewportHeight / 2)));
			return;
		}
		if (matchesKey(data, "home") || matchesKey(data, "g")) {
			this.scrollTop = 0;
			this.followTail = false;
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "end") || matchesKey(data, "shift+g")) {
			this.scrollTop = this.maxScrollTop;
			this.followTail = true;
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "f") || matchesKey(data, "enter") || matchesKey(data, "return")) {
			this.composing = true;
			this.followTail = true;
			this.syncInputFocus();
			this.tui.requestRender();
			return;
		}

		if (matchesKey(data, "n")) {
			this.startNewThread();
			return;
		}

		if (matchesKey(data, "c")) {
			const text = this.latestAnswer();
			if (!text) {
				this.setToast("Nothing to copy");
				return;
			}
			void copyToClipboard(text)
				.then(() => {
					if (!this.disposed) this.setToast("Copied last answer to clipboard");
				})
				.catch((err) => {
					if (!this.disposed) {
						this.setToast(`Copy failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				});
			return;
		}

		if (matchesKey(data, "i")) {
			const text = this.latestAnswer();
			if (!text) {
				this.setToast("Nothing to insert");
				return;
			}
			const existing = this.ctx.ui.getEditorText();
			const combined = existing.trim() ? `${existing}\n\n${text}` : text;
			this.ctx.ui.setEditorText(combined);
			this.close();
			this.ctx.ui.notify("Inserted /btw answer into editor", "info");
		}
	}

	private renderAnswerLines(turn: SideTurn, contentWidth: number): readonly string[] {
		const cached = this.markdownCache.get(turn);
		if (cached && cached.answer === turn.answer && cached.width === contentWidth) {
			return cached.lines;
		}
		const md = new Markdown(turn.answer, 0, 0, this.mdTheme);
		const lines = [...md.render(contentWidth)];
		this.markdownCache.set(turn, { answer: turn.answer, width: contentWidth, lines });
		return lines;
	}

	private renderBodyLines(contentWidth: number): string[] {
		const th = this.theme;
		const thread = this.currentThread();

		if (thread.turns.length === 0) {
			return wrapTextWithAnsi(
				th.fg(
					"dim",
					"Ask a side question about the current session. Nothing here enters the main conversation history.",
				),
				contentWidth,
			);
		}

		const lines: string[] = [];

		for (let i = 0; i < thread.turns.length; i++) {
			const turn = thread.turns[i]!;
			if (i > 0) {
				lines.push(th.fg("dim", "─".repeat(Math.min(contentWidth, 24))));
				lines.push("");
			}

			const qPrefix = th.fg("accent", th.bold("You: "));
			const wrappedQ = wrapTextWithAnsi(`${qPrefix}${turn.question}`, contentWidth);
			lines.push(...wrappedQ);
			lines.push("");

			if (turn.answer) {
				lines.push(...this.renderAnswerLines(turn, contentWidth));
			} else if (turn.status === "streaming") {
				const frame = SPINNER_FRAMES[this.spinnerFrame]!;
				const label = turn.thinking ? "Thinking…" : "Answering…";
				lines.push(th.fg("accent", `${frame} ${label}`));
			}

			if (turn.status === "streaming" && turn.answer) {
				const frame = SPINNER_FRAMES[this.spinnerFrame]!;
				lines.push(th.fg("dim", `${frame} streaming…`));
			} else if (turn.status === "cancelled") {
				lines.push(th.fg("warning", "[cancelled]"));
			} else if (turn.status === "error") {
				lines.push(th.fg("error", `[error: ${turn.errorMessage || "request failed"}]`));
			}

			if (i < thread.turns.length - 1) {
				lines.push("");
			}
		}

		return lines;
	}

	private renderSidebarRows(listContentWidth: number, paneRows: number, listFocused: boolean): string[] {
		const th = this.theme;
		this.lastListViewportHeight = paneRows;
		this.ensureSelectedVisible(paneRows);

		const rows: string[] = [];
		const end = Math.min(this.threads.length, this.listScrollTop + paneRows);

		for (let i = this.listScrollTop; i < end; i++) {
			const thread = this.threads[i]!;
			const isSelected = i === this.threadIndex;
			const isStreamingThis = isSelected && this.streaming;

			const marker = isStreamingThis
				? `${SPINNER_FRAMES[this.spinnerFrame]} `
				: isSelected
					? listFocused
						? "▸ "
						: "• "
					: "  ";

			const countSuffix = thread.turns.length > 1 ? ` ·${thread.turns.length}` : "";
			const titleMax = Math.max(4, listContentWidth - visibleWidth(marker) - countSuffix.length);
			const rawTitle = truncateToWidth(threadTitle(thread), titleMax);

			if (isSelected && listFocused) {
				const line = padLine(
					`${th.fg("accent", th.bold(marker))}${th.fg("text", th.bold(rawTitle))}${th.fg("muted", countSuffix)}`,
					listContentWidth,
				);
				rows.push(th.bg("selectedBg", line));
			} else if (isSelected) {
				rows.push(
					padLine(
						`${th.fg("accent", marker)}${th.fg("accent", th.bold(rawTitle))}${th.fg("dim", countSuffix)}`,
						listContentWidth,
					),
				);
			} else {
				rows.push(
					padLine(`${th.fg("dim", marker)}${th.fg("muted", rawTitle)}${th.fg("dim", countSuffix)}`, listContentWidth),
				);
			}
		}

		while (rows.length < paneRows) {
			rows.push(" ".repeat(listContentWidth));
		}

		return rows;
	}

	private buildFooterText(showSidebar: boolean): string {
		const th = this.theme;
		if (this.toastText) {
			return th.fg("success", this.toastText);
		}
		if (this.composing) {
			return th.fg("dim", "Enter send • Esc back");
		}
		if (this.streaming) {
			return th.fg("dim", "Esc abort • ↑↓ scroll");
		}
		if (showSidebar && this.focusPane === "list") {
			return th.fg("dim", "↑↓ select • →/Enter open • f follow up • n new • d delete • Esc close");
		}
		const hints = ["f follow up", "c copy", "i to editor", "↑↓ scroll"];
		if (showSidebar) hints.push("←/Tab threads");
		hints.push("n new", "Esc close");
		return th.fg("dim", hints.join(" • "));
	}

	render(width: number): string[] {
		const th = this.theme;
		const boxWidth = Math.max(36, width);
		const innerWidth = boxWidth - 2;
		const showSidebar = innerWidth >= MIN_SPLIT_INNER_WIDTH;
		this.lastShowSidebar = showSidebar;

		if (!showSidebar && this.focusPane === "list") {
			this.focusPane = "chat";
		}

		const border = (s: string) => th.fg("border", s);
		const termRows = this.tui.terminal.rows || 30;
		const maxOverlayRows = Math.max(12, Math.floor(termRows * 0.84) - 2);
		const baseChromeRows = 2 /* top/bottom borders */ + 2 /* header + divider */ + 2 /* footer divider + footer */;
		const totalPaneRows = Math.max(6, maxOverlayRows - baseChromeRows);

		if (!showSidebar) {
			return this.renderSinglePane(boxWidth, innerWidth, totalPaneRows, border);
		}

		const leftPaneWidth = Math.max(20, Math.min(30, Math.floor(innerWidth * 0.28)));
		const rightPaneWidth = innerWidth - leftPaneWidth - 1;
		this.lastLeftPaneWidth = leftPaneWidth;

		const leftContentWidth = Math.max(12, leftPaneWidth - 2);
		const rightContentWidth = Math.max(20, rightPaneWidth - 2);

		const inputLines = this.composing ? [...this.input.render(rightContentWidth)] : [];
		const inputChrome = this.composing ? inputLines.length + 1 : 0;
		const chatViewportHeight = Math.max(4, totalPaneRows - inputChrome);
		this.lastChatViewportHeight = chatViewportHeight;

		const bodyLines = this.renderBodyLines(rightContentWidth);
		this.maxScrollTop = Math.max(0, bodyLines.length - chatViewportHeight);
		if (this.followTail) {
			this.scrollTop = this.maxScrollTop;
		} else {
			this.scrollTop = Math.max(0, Math.min(this.scrollTop, this.maxScrollTop));
		}

		// Use compact height when there are only a few lines and few threads, up to totalPaneRows.
		const desiredPaneRows = Math.max(
			Math.min(this.threads.length + 1, totalPaneRows),
			Math.min(bodyLines.length + inputChrome, totalPaneRows),
			8,
		);
		const paneRows = Math.min(totalPaneRows, desiredPaneRows);
		const effectiveChatRows = Math.max(3, paneRows - inputChrome);
		this.lastChatViewportHeight = effectiveChatRows;
		this.maxScrollTop = Math.max(0, bodyLines.length - effectiveChatRows);
		if (this.followTail) {
			this.scrollTop = this.maxScrollTop;
		} else {
			this.scrollTop = Math.max(0, Math.min(this.scrollTop, this.maxScrollTop));
		}

		const chatSlice = bodyLines.slice(this.scrollTop, this.scrollTop + effectiveChatRows);
		while (chatSlice.length < effectiveChatRows) {
			chatSlice.push("");
		}

		const listFocused = this.focusPane === "list" && !this.composing && !this.streaming;
		const chatFocused = !listFocused;
		const sidebarRows = this.renderSidebarRows(leftContentWidth, paneRows, listFocused);

		// Left header
		const leftTitle = listFocused
			? th.fg("accent", th.bold("▸ Threads"))
			: th.fg("muted", "Threads");
		const leftCount = th.fg("dim", `${this.threadIndex + 1}/${this.threads.length}`);
		let leftHeader = leftTitle;
		const leftGap = leftContentWidth - visibleWidth(leftTitle) - visibleWidth(leftCount);
		if (leftGap >= 1) {
			leftHeader = `${leftTitle}${" ".repeat(leftGap)}${leftCount}`;
		}

		// Right header
		const thread = this.currentThread();
		const btwBadge = chatFocused ? th.fg("accent", th.bold("btw")) : th.fg("muted", "btw");
		const modelPart = thread.modelLabel ? ` • ${thread.modelLabel}` : "";
		const statusPart = this.streaming
			? ` • ${th.fg("accent", `${SPINNER_FRAMES[this.spinnerFrame]} streaming`)}`
			: thread.turns.length > 0
				? ` • ${thread.turns.length} ${thread.turns.length === 1 ? "turn" : "turns"}`
				: "";
		const rightHeaderLeft = `${btwBadge}${th.fg("dim", modelPart)}${statusPart}`;

		let rightHeader = rightHeaderLeft;
		if (this.maxScrollTop > 0) {
			const top = this.scrollTop + 1;
			const bottom = Math.min(bodyLines.length, this.scrollTop + effectiveChatRows);
			const scrollBadge = th.fg("dim", `${top}-${bottom}/${bodyLines.length}`);
			const rightGap = rightContentWidth - visibleWidth(rightHeaderLeft) - visibleWidth(scrollBadge);
			if (rightGap >= 2) {
				rightHeader = `${rightHeaderLeft}${" ".repeat(rightGap)}${scrollBadge}`;
			}
		}

		const midDiv = listFocused ? th.fg("borderAccent", "│") : border("│");
		const out: string[] = [];

		// Top border + header + header divider
		out.push(border(`╭${"─".repeat(leftPaneWidth)}┬${"─".repeat(rightPaneWidth)}╮`));
		out.push(
			`${border("│")} ${padLine(leftHeader, leftContentWidth)} ${midDiv} ${padLine(rightHeader, rightContentWidth)} ${border("│")}`,
		);
		out.push(border(`├${"─".repeat(leftPaneWidth)}┼${"─".repeat(rightPaneWidth)}┤`));

		// Pane body rows
		for (let r = 0; r < effectiveChatRows; r++) {
			const leftCell = sidebarRows[r] ?? " ".repeat(leftContentWidth);
			const rightCell = padLine(chatSlice[r] ?? "", rightContentWidth);
			out.push(`${border("│")} ${leftCell} ${midDiv} ${rightCell} ${border("│")}`);
		}

		// Optional follow-up input bar at bottom of right pane
		if (this.composing) {
			const divRowIdx = effectiveChatRows;
			const leftCell = sidebarRows[divRowIdx] ?? " ".repeat(leftContentWidth);
			out.push(`${border("│")} ${leftCell} ${border(`├${"─".repeat(rightPaneWidth)}┤`)}`);
			for (let j = 0; j < inputLines.length; j++) {
				const leftInputCell = sidebarRows[divRowIdx + 1 + j] ?? " ".repeat(leftContentWidth);
				const rightInputCell = padLine(inputLines[j] ?? "", rightContentWidth);
				out.push(`${border("│")} ${leftInputCell} ${midDiv} ${rightInputCell} ${border("│")}`);
			}
		}

		// Footer
		const footerText = this.buildFooterText(true);
		out.push(border(`├${"─".repeat(leftPaneWidth)}┴${"─".repeat(rightPaneWidth)}┤`));
		out.push(`${border("│")} ${padLine(footerText, innerWidth - 2)} ${border("│")}`);
		out.push(border(`╰${"─".repeat(innerWidth)}╯`));

		return out;
	}

	private renderSinglePane(
		_boxWidth: number,
		innerWidth: number,
		totalPaneRows: number,
		border: (s: string) => string,
	): string[] {
		const th = this.theme;
		const contentWidth = Math.max(16, innerWidth - 2);
		const row = (content: string) => `${border("│")} ${padLine(content, contentWidth)} ${border("│")}`;
		const divider = () => border(`├${"─".repeat(innerWidth)}┤`);

		const inputLines = this.composing ? [...this.input.render(contentWidth)] : [];
		const inputChrome = this.composing ? inputLines.length + 1 : 0;
		const chatViewportHeight = Math.max(4, totalPaneRows - inputChrome);
		this.lastChatViewportHeight = chatViewportHeight;

		const bodyLines = this.renderBodyLines(contentWidth);
		this.maxScrollTop = Math.max(0, bodyLines.length - chatViewportHeight);
		if (this.followTail) {
			this.scrollTop = this.maxScrollTop;
		} else {
			this.scrollTop = Math.max(0, Math.min(this.scrollTop, this.maxScrollTop));
		}

		const visibleHeight = Math.min(chatViewportHeight, Math.max(3, bodyLines.length));
		const sliced = bodyLines.slice(this.scrollTop, this.scrollTop + visibleHeight);
		while (sliced.length < visibleHeight) sliced.push("");

		const thread = this.currentThread();
		const modelPart = thread.modelLabel ? ` • ${thread.modelLabel}` : "";
		const header = `${th.fg("accent", th.bold("btw"))}${th.fg("dim", modelPart)}`;

		const out: string[] = [];
		out.push(border(`╭${"─".repeat(innerWidth)}╮`));
		out.push(row(header));
		out.push(divider());
		for (const line of sliced) out.push(row(line));
		if (this.composing) {
			out.push(divider());
			for (const line of inputLines) out.push(row(line));
		}
		out.push(divider());
		out.push(row(this.buildFooterText(false)));
		out.push(border(`╰${"─".repeat(innerWidth)}╯`));
		return out;
	}

	invalidate(): void {
		this.mdTheme = getMarkdownTheme();
		this.markdownCache.clear();
		this.input.invalidate();
	}

	dispose(): void {
		this.disposed = true;
		this.stopSpinner();
		if (this.toastTimer) {
			clearTimeout(this.toastTimer);
			this.toastTimer = null;
		}
		this.abortStream();
	}
}

export default function btwExtension(pi: ExtensionAPI) {
	const threadsBySession = new Map<string, SideThread[]>();
	let nextThreadId = 1;

	function getSessionThreads(ctx: ExtensionCommandContext): SideThread[] {
		const sessionKey = ctx.sessionManager.getSessionId() || "ephemeral";
		let list = threadsBySession.get(sessionKey);
		if (!list) {
			list = [];
			threadsBySession.set(sessionKey, list);
		}
		return list;
	}

	pi.registerCommand("btw", {
		description: "Ask an ephemeral side question with follow-ups without polluting the main chat",
		handler: async (args, ctx) => {
			if (ctx.mode !== "tui") {
				ctx.ui.notify("/btw requires interactive TUI mode", "error");
				return;
			}

			if (!ctx.model) {
				ctx.ui.notify("No active model selected", "error");
				return;
			}

			const question = args.trim();
			const threads = getSessionThreads(ctx);

			const createThread = (): SideThread => ({
				id: nextThreadId++,
				createdAt: Date.now(),
				modelLabel: ctx.model?.id ?? "",
				systemPrompt: buildBtwSystemPrompt(ctx),
				turns: [],
				messages: [],
			});

			if (question || threads.length === 0) {
				threads.unshift(createThread());
				while (threads.length > MAX_THREADS_PER_SESSION) {
					threads.pop();
				}
			}

			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) =>
					new BtwOverlay(
						tui,
						theme,
						ctx,
						threads,
						0,
						createThread,
						() => done(undefined),
						question || undefined,
					),
				{
					overlay: true,
					overlayOptions: {
						width: "90%",
						minWidth: 56,
						maxHeight: "84%",
						anchor: "center",
						margin: 1,
					},
				},
			);

			// Prune empty draft threads on close.
			for (let i = threads.length - 1; i >= 0; i--) {
				if (threads[i]!.turns.length === 0) {
					threads.splice(i, 1);
				}
			}
		},
	});
}
