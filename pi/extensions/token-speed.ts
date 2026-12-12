/**
 * Token Speed & TTFT Status Extension
 *
 * Displays live streaming generation speed (tok/s) and time-to-first-token (TTFT)
 * in Pi's footer status line, reconciled against provider-billed output tokens
 * when each assistant message finishes.
 *
 * Command:
 *   /tps   Toggle the token speed readout on/off
 */

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ThemeColor } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "token-speed";
const CHARS_PER_TOKEN = 4;
const WINDOW_MS = 2000;
const MIN_LIVE_MS = 250;
const UPDATE_INTERVAL_MS = 150;

interface Sample {
	t: number;
	tokens: number;
}

interface Snapshot {
	tps: number | null;
	tokens: number | null;
	ttftMs: number | null;
	live: boolean;
	estimated: boolean;
}

function formatTtft(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 10_000) return `${(ms / 1000).toFixed(2)}s`;
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatTokens(n: number): string {
	if (n < 1000) return `${Math.round(n)} tok`;
	return `${(n / 1000).toFixed(1)}k tok`;
}

function speedColor(tps: number): ThemeColor {
	if (tps >= 45) return "accent";
	if (tps >= 25) return "success";
	if (tps >= 12) return "warning";
	return "error";
}

function renderStatus(ctx: ExtensionContext, snapshot: Snapshot): string {
	const theme = ctx.ui.theme;
	const parts: string[] = [];
	const estPrefix = snapshot.estimated ? "~" : "";

	if (snapshot.tps !== null && Number.isFinite(snapshot.tps) && snapshot.tps > 0) {
		const rate = `${estPrefix}${snapshot.tps.toFixed(1)} tok/s`;
		parts.push(theme.fg(speedColor(snapshot.tps), rate));
	} else if (snapshot.live) {
		parts.push(theme.fg("muted", "…"));
	}

	if (snapshot.tokens !== null && Number.isFinite(snapshot.tokens) && Math.round(snapshot.tokens) > 0) {
		parts.push(theme.fg("muted", `${estPrefix}${formatTokens(snapshot.tokens)}`));
	}

	if (snapshot.ttftMs !== null && Number.isFinite(snapshot.ttftMs)) {
		parts.push(theme.fg("dim", `TTFT ${formatTtft(snapshot.ttftMs)}`));
	}

	if (parts.length === 0) return "";
	const bolt = theme.fg(snapshot.live ? "accent" : "muted", "⚡");
	return `${bolt} ${parts.join(theme.fg("dim", " · "))}`;
}

export default function (pi: ExtensionAPI) {
	let enabled = true;
	let streaming = false;
	let requestStartMs: number | null = null;
	let firstTokenMs: number | null = null;
	let ttftMs: number | null = null;
	let estTokens = 0;
	let lastRenderMs = 0;
	let samples: Sample[] = [];
	let lastSnapshot: Snapshot | null = null;

	const resetStreamState = () => {
		streaming = false;
		firstTokenMs = null;
		ttftMs = null;
		estTokens = 0;
		lastRenderMs = 0;
		samples = [];
	};

	const resetAll = () => {
		requestStartMs = null;
		lastSnapshot = null;
		resetStreamState();
	};

	const applyStatus = (ctx: ExtensionContext, snapshot: Snapshot | null) => {
		if (!ctx.hasUI) return;
		if (!enabled || !snapshot) {
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}
		const text = renderStatus(ctx, snapshot);
		ctx.ui.setStatus(STATUS_KEY, text || undefined);
	};

	const computeWindowTps = (now: number): number | null => {
		if (firstTokenMs === null || now - firstTokenMs < MIN_LIVE_MS) return null;
		const cutoff = now - WINDOW_MS;
		while (samples.length > 0 && samples[0].t < cutoff) {
			samples.shift();
		}
		if (samples.length === 0) return null;
		let windowTokens = 0;
		for (const s of samples) windowTokens += s.tokens;
		const spanMs = Math.max(now - Math.max(firstTokenMs, cutoff), MIN_LIVE_MS);
		return (windowTokens / spanMs) * 1000;
	};

	pi.on("session_start", (_event, ctx) => {
		resetAll();
		applyStatus(ctx, null);
	});

	pi.on("session_shutdown", () => {
		resetAll();
	});

	pi.on("turn_start", () => {
		resetStreamState();
		requestStartMs = performance.now();
	});

	pi.on("before_provider_request", () => {
		if (!streaming) {
			resetStreamState();
			requestStartMs = performance.now();
		}
	});

	pi.on("message_start", (event) => {
		if (event.message.role !== "assistant") return;
		resetStreamState();
		streaming = true;
		if (requestStartMs === null) {
			requestStartMs = performance.now();
		}
	});

	pi.on("message_update", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const ev = event.assistantMessageEvent;
		if (ev.type !== "text_delta" && ev.type !== "thinking_delta" && ev.type !== "toolcall_delta") {
			return;
		}
		if (!ev.delta || ev.delta.length === 0) return;

		const now = performance.now();
		const tokens = ev.delta.length / CHARS_PER_TOKEN;
		estTokens += tokens;
		samples.push({ t: now, tokens });

		let shouldRender = false;
		if (firstTokenMs === null) {
			firstTokenMs = now;
			ttftMs = requestStartMs !== null ? Math.max(0, now - requestStartMs) : null;
			shouldRender = true;
		} else if (now - lastRenderMs >= UPDATE_INTERVAL_MS) {
			shouldRender = true;
		}

		if (shouldRender) {
			lastRenderMs = now;
			const snapshot: Snapshot = {
				tps: computeWindowTps(now),
				tokens: estTokens > 0 ? estTokens : null,
				ttftMs,
				live: true,
				estimated: true,
			};
			lastSnapshot = snapshot;
			applyStatus(ctx, snapshot);
		}
	});

	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const endMs = performance.now();
		const msg = event.message as AssistantMessage;

		const billedOutput = msg.usage?.output ?? 0;
		const tokens = billedOutput > 0 ? billedOutput : estTokens;
		const totalMs =
			requestStartMs !== null
				? Math.max(0, endMs - requestStartMs)
				: (msg.durationMs ?? 0);
		const decodeMs = firstTokenMs !== null ? Math.max(0, endMs - firstTokenMs) : 0;

		let finalTps: number | null = null;
		if (tokens > 0) {
			// Guard against providers that hide reasoning until the end of the turn:
			// if billed output far exceeds streamed deltas, decodeMs misses hidden generation time.
			const hiddenReasoningDominates =
				billedOutput > 0 && (estTokens === 0 || billedOutput / estTokens > 3);
			const durationMs =
				!hiddenReasoningDominates && decodeMs >= 100 ? decodeMs : totalMs;
			if (durationMs > 0) {
				finalTps = (tokens / durationMs) * 1000;
			}
		}

		if (finalTps !== null || ttftMs !== null) {
			lastSnapshot = {
				tps: finalTps,
				tokens: tokens > 0 ? tokens : null,
				ttftMs,
				live: false,
				estimated: billedOutput <= 0,
			};
			applyStatus(ctx, lastSnapshot);
		}

		requestStartMs = null;
		resetStreamState();
	});

	pi.registerCommand("tps", {
		description: "Toggle token speed & TTFT status readout",
		handler: async (_args, ctx) => {
			enabled = !enabled;
			applyStatus(ctx, enabled ? lastSnapshot : null);
			ctx.ui.notify(`Token speed readout ${enabled ? "enabled" : "disabled"}`, "info");
		},
	});
}
