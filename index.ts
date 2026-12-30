import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getTelegramBotKey, tryLockTelegramBot, type TelegramConnectionLock } from "./connection-lock.ts";

interface TelegramConfig {
	botToken?: string;
	botUsername?: string;
	botId?: number;
	allowedUserId?: number;
	lastUpdateId?: number;
}

const newSessionCommand = "new-session";
const connectionHandoffKey = Symbol.for("pi-telegram.connection-handoff");
type ConnectionHandoff = {
	agentDir: string;
	lock?: TelegramConnectionLock;
	releaseTimer?: ReturnType<typeof setTimeout>;
} & (
	| { reason: "new"; targetSessionFile?: string; replyChatId?: number }
	| { reason: "reload"; sessionId: string }
);
const processState = globalThis as typeof globalThis & { [connectionHandoffKey]?: ConnectionHandoff };

interface TelegramApiResponse<T> {
	ok: boolean;
	result?: T;
	description?: string;
	error_code?: number;
	parameters?: { retry_after?: number };
}

class TelegramRateLimitError extends Error {
	readonly retryAfterSeconds: number;

	constructor(message: string, retryAfterSeconds: number) {
		super(message);
		this.retryAfterSeconds = retryAfterSeconds;
	}
}

interface TelegramUser {
	id: number;
	is_bot: boolean;
	first_name: string;
	username?: string;
}

interface TelegramChat {
	id: number;
	type: string;
}

interface TelegramPhotoSize {
	file_id: string;
	file_size?: number;
}

interface TelegramDocument {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVideo {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAudio {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramVoice {
	file_id: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramAnimation {
	file_id: string;
	file_name?: string;
	mime_type?: string;
	file_size?: number;
}

interface TelegramSticker {
	file_id: string;
	emoji?: string;
}

interface TelegramFileInfo {
	file_id: string;
	fileName: string;
	mimeType?: string;
	isImage: boolean;
}

interface TelegramMessage {
	message_id: number;
	chat: TelegramChat;
	from?: TelegramUser;
	text?: string;
	caption?: string;
	media_group_id?: string;
	photo?: TelegramPhotoSize[];
	document?: TelegramDocument;
	video?: TelegramVideo;
	audio?: TelegramAudio;
	voice?: TelegramVoice;
	animation?: TelegramAnimation;
	sticker?: TelegramSticker;
}

interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	edited_message?: TelegramMessage;
}

interface TelegramGetFileResult {
	file_path: string;
}

interface TelegramSentMessage {
	message_id: number;
}

interface DownloadedTelegramFile {
	path: string;
	fileName: string;
	isImage: boolean;
	mimeType?: string;
}

interface PendingTelegramTurn {
	chatId: number;
	queuedAttachments: QueuedAttachment[];
	content: Array<TextContent | ImageContent>;
	historyText: string;
}

interface AssistantReply {
	text?: string;
	stopReason?: string;
	errorMessage?: string;
}

type ActiveTelegramTurn = PendingTelegramTurn & { reply?: AssistantReply };

interface ConsoleMirror {
	chatId: number;
	signal: AbortSignal;
	errorMessage?: string;
}

interface QueuedAttachment {
	path: string;
	fileName: string;
}

interface TelegramPreviewState {
	mode: "draft" | "message";
	draftId?: number;
	messageId?: number;
	pendingText: string;
	lastSentText: string;
	flushTimer?: ReturnType<typeof setTimeout>;
}

interface TelegramMediaGroupState {
	messages: TelegramMessage[];
	flushTimer?: ReturnType<typeof setTimeout>;
}

const TELEGRAM_PREFIX = "[telegram]";
const MAX_MESSAGE_LENGTH = 4096;
const MAX_ATTACHMENTS_PER_TURN = 10;
const PREVIEW_THROTTLE_MS = 750;
const CONNECTION_HANDOFF_TIMEOUT_MS = 60_000;
const CONSOLE_SEND_TIMEOUT_MS = 10_000;
const CONSOLE_MAX_RATE_LIMIT_RETRIES = 2;
const CONSOLE_MAX_RETRY_DELAY_SECONDS = 30;
const TELEGRAM_DRAFT_ID_MAX = 2_147_483_647;
const TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS = 1200;

const SYSTEM_PROMPT_SUFFIX = `

Telegram bridge extension is active.
- Messages forwarded from Telegram are prefixed with "[telegram]".
- [telegram] messages may include local temp file paths for Telegram attachments. Read those files as needed.
- If a [telegram] user asked for a file or generated artifact, use the telegram_attach tool with the local file path so the extension can send it with your next final reply.
- Do not assume mentioning a local file path in plain text will send it to Telegram. Use telegram_attach.`;

function isTelegramPrompt(prompt: string): boolean {
	return prompt.trimStart().startsWith(TELEGRAM_PREFIX);
}

function sanitizeFileName(name: string): string {
	return name.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function guessExtensionFromMime(mimeType: string | undefined, fallback: string): string {
	if (!mimeType) return fallback;
	const normalized = mimeType.toLowerCase();
	if (normalized === "image/jpeg") return ".jpg";
	if (normalized === "image/png") return ".png";
	if (normalized === "image/webp") return ".webp";
	if (normalized === "image/gif") return ".gif";
	if (normalized === "audio/ogg") return ".ogg";
	if (normalized === "audio/mpeg") return ".mp3";
	if (normalized === "audio/wav") return ".wav";
	if (normalized === "video/mp4") return ".mp4";
	if (normalized === "application/pdf") return ".pdf";
	return fallback;
}

function guessMediaType(path: string): string | undefined {
	const ext = extname(path).toLowerCase();
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
	if (ext === ".png") return "image/png";
	if (ext === ".webp") return "image/webp";
	if (ext === ".gif") return "image/gif";
	return undefined;
}

function isImageMimeType(mimeType: string | undefined): boolean {
	return mimeType?.toLowerCase().startsWith("image/") ?? false;
}

function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

function chunkParagraphs(text: string): string[] {
	if (text.length <= MAX_MESSAGE_LENGTH) return [text];

	const normalized = text.replace(/\r\n/g, "\n");
	const paragraphs = normalized.split(/\n\n+/);
	const chunks: string[] = [];
	let current = "";

	const flushCurrent = (): void => {
		if (current.trim().length > 0) chunks.push(current);
		current = "";
	};

	const splitLongBlock = (block: string): string[] => {
		if (block.length <= MAX_MESSAGE_LENGTH) return [block];
		const lines = block.split("\n");
		const lineChunks: string[] = [];
		let lineCurrent = "";
		for (const line of lines) {
			const candidate = lineCurrent.length === 0 ? line : `${lineCurrent}\n${line}`;
			if (candidate.length <= MAX_MESSAGE_LENGTH) {
				lineCurrent = candidate;
				continue;
			}
			if (lineCurrent.length > 0) {
				lineChunks.push(lineCurrent);
				lineCurrent = "";
			}
			if (line.length <= MAX_MESSAGE_LENGTH) {
				lineCurrent = line;
				continue;
			}
			for (let i = 0; i < line.length; ) {
				let end = Math.min(i + MAX_MESSAGE_LENGTH, line.length);
				// Don't split a Unicode code point across two Telegram messages.
				if (end < line.length && line.codePointAt(end - 1)! > 0xffff) end--;
				lineChunks.push(line.slice(i, end));
				i = end;
			}
		}
		if (lineCurrent.length > 0) lineChunks.push(lineCurrent);
		return lineChunks;
	};

	for (const paragraph of paragraphs) {
		if (paragraph.length === 0) continue;
		const parts = splitLongBlock(paragraph);
		for (const part of parts) {
			const candidate = current.length === 0 ? part : `${current}\n\n${part}`;
			if (candidate.length <= MAX_MESSAGE_LENGTH) {
				current = candidate;
			} else {
				flushCurrent();
				current = part;
			}
		}
	}
	flushCurrent();
	return chunks;
}

async function readConfig(): Promise<TelegramConfig> {
	try {
		const content = await readFile(join(getAgentDir(), "telegram.json"), "utf8");
		const parsed = JSON.parse(content) as TelegramConfig;
		return parsed;
	} catch {
		return {};
	}
}

async function writeConfig(config: TelegramConfig): Promise<void> {
	const agentDir = getAgentDir();
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "telegram.json"), JSON.stringify(config, null, "\t") + "\n", {
		encoding: "utf8",
		mode: 0o600,
	});
}

export default function (pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	const tempDir = join(agentDir, "tmp", "telegram");
	let config: TelegramConfig = {};
	let pollingController: AbortController | undefined;
	let pollingPromise: Promise<number | undefined> | undefined;
	let pollingStart: Promise<boolean> | undefined;
	let pollingStop: Promise<void> | undefined;
	let connectionLock: TelegramConnectionLock | undefined;
	let connectionBlocked = false;
	let newSessionChatId: number | undefined;
	let creatingSession = false;
	let sessionClosing = false;
	let queuedTelegramTurns: PendingTelegramTurn[] = [];
	let activeTelegramTurn: ActiveTelegramTurn | undefined;
	let consoleMirror: ConsoleMirror | undefined;
	let consoleDelivery = Promise.resolve();
	let pendingConsoleReplies = 0;
	let typingInterval: ReturnType<typeof setInterval> | undefined;
	let currentAbort: (() => void) | undefined;
	let preserveQueuedTurnsAsHistory = false;
	let setupInProgress = false;
	let previewState: TelegramPreviewState | undefined;
	let draftSupport: "unknown" | "supported" | "unsupported" = "unknown";
	let nextDraftId = 0;
	const mediaGroups = new Map<string, TelegramMediaGroupState>();

	function allocateDraftId(): number {
		nextDraftId = nextDraftId >= TELEGRAM_DRAFT_ID_MAX ? 1 : nextDraftId + 1;
		return nextDraftId;
	}

	function updateStatus(ctx: ExtensionContext, error?: string): void {
		const theme = ctx.ui.theme;
		const label = theme.fg("accent", "telegram");
		if (error) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("error", "error")} ${theme.fg("muted", error)}`);
			return;
		}
		if (!config.botToken && !connectionBlocked) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("muted", "not configured")}`);
			return;
		}
		if (!pollingPromise) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("muted", "disconnected")}`);
			return;
		}
		if (!config.allowedUserId) {
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("warning", "awaiting pairing")}`);
			return;
		}
		if (activeTelegramTurn || queuedTelegramTurns.length > 0) {
			const queued = queuedTelegramTurns.length > 0 ? theme.fg("muted", ` +${queuedTelegramTurns.length} queued`) : "";
			ctx.ui.setStatus("telegram", `${label} ${theme.fg("accent", "processing")}${queued}`);
			return;
		}
		ctx.ui.setStatus("telegram", `${label} ${theme.fg("success", "connected")}`);
	}

	async function callTelegram<TResponse>(
		method: string,
		body: Record<string, unknown>,
		options?: { signal?: AbortSignal },
	): Promise<TResponse> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
			signal: options?.signal,
		});
			const data = (await response.json()) as TelegramApiResponse<TResponse>;
		if (!data.ok || data.result === undefined) {
			const message = data.description || `Telegram API ${method} failed`;
			if (data.error_code === 429 || response.status === 429) {
				throw new TelegramRateLimitError(message, data.parameters?.retry_after ?? 1);
			}
			throw new Error(message);
		}
		return data.result;
	}

	async function callTelegramMultipart<TResponse>(
		method: string,
		fields: Record<string, string>,
		fileField: string,
		filePath: string,
		fileName: string,
		options?: { signal?: AbortSignal },
	): Promise<TResponse> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const form = new FormData();
		for (const [key, value] of Object.entries(fields)) {
			form.set(key, value);
		}
		const buffer = await readFile(filePath);
		form.set(fileField, new Blob([buffer]), fileName);
		const response = await fetch(`https://api.telegram.org/bot${config.botToken}/${method}`, {
			method: "POST",
			body: form,
			signal: options?.signal,
		});
		const data = (await response.json()) as TelegramApiResponse<TResponse>;
		if (!data.ok || data.result === undefined) {
			throw new Error(data.description || `Telegram API ${method} failed`);
		}
		return data.result;
	}

	async function downloadTelegramFile(fileId: string, suggestedName: string): Promise<string> {
		if (!config.botToken) throw new Error("Telegram bot token is not configured");
		const file = await callTelegram<TelegramGetFileResult>("getFile", { file_id: fileId });
		await mkdir(tempDir, { recursive: true, mode: 0o700 });
		const targetPath = join(tempDir, `${Date.now()}-${sanitizeFileName(suggestedName)}`);
		const response = await fetch(`https://api.telegram.org/file/bot${config.botToken}/${file.file_path}`);
		if (!response.ok) throw new Error(`Failed to download Telegram file: ${response.status}`);
		const arrayBuffer = await response.arrayBuffer();
		await writeFile(targetPath, Buffer.from(arrayBuffer), { mode: 0o600 });
		return targetPath;
	}

	function startTypingLoop(ctx: ExtensionContext, chatId: number): void {
		const signal = pollingController?.signal;
		if (typingInterval || !signal || signal.aborted) return;

		const sendTyping = async (): Promise<void> => {
			if (signal.aborted || config.allowedUserId !== chatId) return;
			try {
				await callTelegram("sendChatAction", { chat_id: chatId, action: "typing" }, {
					signal: AbortSignal.any([signal, AbortSignal.timeout(CONSOLE_SEND_TIMEOUT_MS)]),
				});
			} catch (error) {
				if (signal.aborted) return;
				const message = error instanceof Error ? error.message : String(error);
				updateStatus(ctx, `typing failed: ${message}`);
			}
		};

		void sendTyping();
		typingInterval = setInterval(() => {
			void sendTyping();
		}, 4000);
	}

	function stopTypingLoop(): void {
		if (!typingInterval) return;
		clearInterval(typingInterval);
		typingInterval = undefined;
	}

	function isAssistantMessage(message: AgentMessage): boolean {
		return (message as unknown as { role?: string }).role === "assistant";
	}

	function getMessageText(message: AgentMessage): string {
		const value = message as unknown as Record<string, unknown>;
		const content = Array.isArray(value.content) ? value.content : [];
		return content
			.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null && "type" in block)
			.filter((block) => block.type === "text" && typeof block.text === "string")
			.map((block) => block.text as string)
			.join("")
			.trim();
	}

	async function clearPreview(chatId: number): Promise<void> {
		const state = previewState;
		if (!state) return;
		if (state.flushTimer) {
			clearTimeout(state.flushTimer);
			state.flushTimer = undefined;
		}
		previewState = undefined;
		if (state.mode === "draft" && state.draftId !== undefined) {
			try {
				await callTelegram("sendMessageDraft", { chat_id: chatId, draft_id: state.draftId, text: "" });
			} catch {
				// ignore
			}
		}
	}

	async function flushPreview(chatId: number): Promise<void> {
		const state = previewState;
		if (!state) return;
		clearTimeout(state.flushTimer);
		state.flushTimer = undefined;
		const text = state.pendingText.trim();
		if (!text || text === state.lastSentText) return;
		const truncated = text.length > MAX_MESSAGE_LENGTH ? text.slice(0, MAX_MESSAGE_LENGTH) : text;

		if (draftSupport !== "unsupported") {
			const draftId = state.draftId ?? allocateDraftId();
			state.draftId = draftId;
			try {
				await callTelegram("sendMessageDraft", { chat_id: chatId, draft_id: draftId, text: truncated });
				draftSupport = "supported";
				state.mode = "draft";
				state.lastSentText = truncated;
				return;
			} catch {
				draftSupport = "unsupported";
			}
		}

		if (state.messageId === undefined) {
			const sent = await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text: truncated });
			state.messageId = sent.message_id;
			state.mode = "message";
			state.lastSentText = truncated;
			return;
		}
		await callTelegram("editMessageText", { chat_id: chatId, message_id: state.messageId, text: truncated });
		state.mode = "message";
		state.lastSentText = truncated;
	}

	function schedulePreviewFlush(chatId: number): void {
		if (!previewState || previewState.flushTimer) return;
		previewState.flushTimer = setTimeout(() => {
			void flushPreview(chatId);
		}, PREVIEW_THROTTLE_MS);
	}

	async function finalizePreview(chatId: number): Promise<boolean> {
		const state = previewState;
		if (!state) return false;
		await flushPreview(chatId);
		const finalText = (state.pendingText.trim() || state.lastSentText).trim();
		if (!finalText) {
			await clearPreview(chatId);
			return false;
		}
		if (state.mode === "draft") {
			await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text: finalText });
			await clearPreview(chatId);
			return true;
		}
		previewState = undefined;
		return state.messageId !== undefined;
	}

	async function sendTextReply(chatId: number, text: string, signal?: AbortSignal): Promise<void> {
		for (const chunk of chunkParagraphs(text)) {
			for (let retries = 0; ; retries++) {
				const sendSignal = signal && AbortSignal.any([signal, AbortSignal.timeout(CONSOLE_SEND_TIMEOUT_MS)]);
				try {
					await callTelegram<TelegramSentMessage>("sendMessage", { chat_id: chatId, text: chunk }, { signal: sendSignal });
					break;
				} catch (error) {
					if (
						!signal || signal.aborted || !(error instanceof TelegramRateLimitError) ||
						retries >= CONSOLE_MAX_RATE_LIMIT_RETRIES || error.retryAfterSeconds > CONSOLE_MAX_RETRY_DELAY_SECONDS
					) throw error;
					// Telegram explicitly rejected this chunk, so retrying it won't resend earlier chunks.
					await delay(Math.max(1, error.retryAfterSeconds) * 1000, undefined, { signal });
				}
			}
		}
	}

	function queueConsoleReply(mirror: ConsoleMirror, text: string, ctx: ExtensionContext): void {
		pendingConsoleReplies++;
		consoleDelivery = consoleDelivery
			.then(async () => {
				if (mirror.signal.aborted || config.allowedUserId !== mirror.chatId) return;
				await sendTextReply(mirror.chatId, text, mirror.signal);
			})
			.catch((error: unknown) => {
				if (mirror.signal.aborted) return;
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Telegram: could not send console reply (${message})`, "warning");
			})
			.finally(() => {
				pendingConsoleReplies--;
			});
	}

	async function sendQueuedAttachments(turn: ActiveTelegramTurn): Promise<void> {
		for (const attachment of turn.queuedAttachments) {
			try {
				const mediaType = guessMediaType(attachment.path);
				const method = mediaType ? "sendPhoto" : "sendDocument";
				const fieldName = mediaType ? "photo" : "document";
				await callTelegramMultipart<TelegramSentMessage>(
					method,
					{
						chat_id: String(turn.chatId),
					},
					fieldName,
					attachment.path,
					attachment.fileName,
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				await sendTextReply(turn.chatId, `Failed to send attachment ${attachment.fileName}: ${message}`);
			}
		}
	}

	function extractAssistantText(messages: AgentMessage[]): AssistantReply {
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i] as unknown as Record<string, unknown>;
			if (message.role !== "assistant") continue;
			const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
			const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : undefined;
			const content = Array.isArray(message.content) ? message.content : [];
			const text = content
				.filter((block): block is { type: string; text?: string } => typeof block === "object" && block !== null && "type" in block)
				.filter((block) => block.type === "text" && typeof block.text === "string")
				.map((block) => block.text as string)
				.join("")
				.trim();
			return { text: text || undefined, stopReason, errorMessage };
		}
		return {};
	}

	function collectTelegramFileInfos(messages: TelegramMessage[]): TelegramFileInfo[] {
		const files: TelegramFileInfo[] = [];
		for (const message of messages) {
			if (Array.isArray(message.photo) && message.photo.length > 0) {
				const photo = [...message.photo].sort((a, b) => (a.file_size ?? 0) - (b.file_size ?? 0)).pop();
				if (photo) {
					files.push({
						file_id: photo.file_id,
						fileName: `photo-${message.message_id}.jpg`,
						mimeType: "image/jpeg",
						isImage: true,
					});
				}
			}
			if (message.document) {
				const fileName = message.document.file_name || `document-${message.message_id}${guessExtensionFromMime(message.document.mime_type, "")}`;
				files.push({
					file_id: message.document.file_id,
					fileName,
					mimeType: message.document.mime_type,
					isImage: isImageMimeType(message.document.mime_type),
				});
			}
			if (message.video) {
				const fileName = message.video.file_name || `video-${message.message_id}${guessExtensionFromMime(message.video.mime_type, ".mp4")}`;
				files.push({
					file_id: message.video.file_id,
					fileName,
					mimeType: message.video.mime_type,
					isImage: false,
				});
			}
			if (message.audio) {
				const fileName = message.audio.file_name || `audio-${message.message_id}${guessExtensionFromMime(message.audio.mime_type, ".mp3")}`;
				files.push({
					file_id: message.audio.file_id,
					fileName,
					mimeType: message.audio.mime_type,
					isImage: false,
				});
			}
			if (message.voice) {
				files.push({
					file_id: message.voice.file_id,
					fileName: `voice-${message.message_id}${guessExtensionFromMime(message.voice.mime_type, ".ogg")}`,
					mimeType: message.voice.mime_type,
					isImage: false,
				});
			}
			if (message.animation) {
				const fileName = message.animation.file_name || `animation-${message.message_id}${guessExtensionFromMime(message.animation.mime_type, ".mp4")}`;
				files.push({
					file_id: message.animation.file_id,
					fileName,
					mimeType: message.animation.mime_type,
					isImage: false,
				});
			}
			if (message.sticker) {
				files.push({
					file_id: message.sticker.file_id,
					fileName: `sticker-${message.message_id}.webp`,
					mimeType: "image/webp",
					isImage: true,
				});
			}
		}
		return files;
	}

	async function buildTelegramFiles(messages: TelegramMessage[]): Promise<DownloadedTelegramFile[]> {
		const downloaded: DownloadedTelegramFile[] = [];
		for (const file of collectTelegramFileInfos(messages)) {
			const path = await downloadTelegramFile(file.file_id, file.fileName);
			downloaded.push({ path, fileName: file.fileName, isImage: file.isImage, mimeType: file.mimeType });
		}
		return downloaded;
	}

	async function promptForConfig(ctx: ExtensionContext): Promise<void> {
		if (!ctx.hasUI || setupInProgress) return;
		if (connectionLock || pollingStart || pollingStop) {
			ctx.ui.notify("Run /telegram-disconnect before changing this session's Telegram bot.", "warning");
			return;
		}
		setupInProgress = true;
		try {
			const token = await ctx.ui.input("Telegram bot token", "123456:ABCDEF...");
			if (!token) return;

			const nextConfig: TelegramConfig = { ...config, botToken: token.trim() };
			const response = await fetch(`https://api.telegram.org/bot${nextConfig.botToken}/getMe`);
			const data = (await response.json()) as TelegramApiResponse<TelegramUser>;
			if (!data.ok || !data.result) {
				ctx.ui.notify(data.description || "Invalid Telegram bot token", "error");
				return;
			}

			nextConfig.botId = data.result.id;
			nextConfig.botUsername = data.result.username;
			const started = await startPolling(ctx, nextConfig, async () => {
				await writeConfig(nextConfig);
				return nextConfig;
			});
			if (started) {
				ctx.ui.notify(`Telegram bot connected: @${config.botUsername ?? "unknown"}`, "info");
				ctx.ui.notify("Send /start to your bot in Telegram to pair this extension with your account.", "info");
			}
		} finally {
			setupInProgress = false;
		}
	}

	async function releaseConnectionLock(): Promise<void> {
		const lock = connectionLock;
		connectionLock = undefined;
		await lock?.release();
	}

	function stopPolling(keepLock = false): Promise<void> {
		if (pollingStop) return pollingStop;
		stopTypingLoop();
		pollingController?.abort();
		pollingController = undefined;
		pollingStop = (async () => {
			await pollingStart;
			await pollingPromise?.catch(() => undefined);
			if (!keepLock) await releaseConnectionLock();
		})().finally(() => { pollingStop = undefined; });
		return pollingStop;
	}

	function formatTelegramHistoryText(rawText: string, files: DownloadedTelegramFile[]): string {
		let summary = rawText.length > 0 ? rawText : "(no text)";
		if (files.length > 0) {
			summary += `\nAttachments:`;
			for (const file of files) {
				summary += `\n- ${file.path}`;
			}
		}
		return summary;
	}

	async function createTelegramTurn(
		messages: TelegramMessage[],
		historyTurns: PendingTelegramTurn[] = [],
	): Promise<PendingTelegramTurn> {
		const firstMessage = messages[0];
		if (!firstMessage) throw new Error("Missing Telegram message for turn creation");
		const rawText = messages.map((message) => (message.text || message.caption || "").trim()).filter(Boolean).join("\n\n");
		const files = await buildTelegramFiles(messages);
		const content: Array<TextContent | ImageContent> = [];
		let prompt = `${TELEGRAM_PREFIX}`;

		if (historyTurns.length > 0) {
			prompt += `\n\nEarlier Telegram messages arrived after an aborted turn. Treat them as prior user messages, in order:`;
			for (const [index, turn] of historyTurns.entries()) {
				prompt += `\n\n${index + 1}. ${turn.historyText}`;
			}
			prompt += `\n\nCurrent Telegram message:`;
		}

		if (rawText.length > 0) {
			prompt += historyTurns.length > 0 ? `\n${rawText}` : ` ${rawText}`;
		}
		if (files.length > 0) {
			prompt += `\n\nTelegram attachments were saved locally:`;
			for (const file of files) {
				prompt += `\n- ${file.path}`;
			}
		}
		content.push({ type: "text", text: prompt });

		for (const file of files) {
			if (!file.isImage) continue;
			const mediaType = file.mimeType || guessMediaType(file.path);
			if (!mediaType) continue;
			const buffer = await readFile(file.path);
			content.push({
				type: "image",
				data: buffer.toString("base64"),
				mimeType: mediaType,
			});
		}

		return {
			chatId: firstMessage.chat.id,
			queuedAttachments: [],
			content,
			historyText: formatTelegramHistoryText(rawText, files),
		};
	}

	async function dispatchAuthorizedTelegramMessages(messages: TelegramMessage[], ctx: ExtensionContext): Promise<void> {
		const firstMessage = messages[0];
		if (!firstMessage) return;
		const rawText = messages.map((message) => (message.text || message.caption || "").trim()).find((text) => text.length > 0) || "";
		const lower = rawText.toLowerCase();

		if (lower === "stop" || lower === "/stop") {
			if (currentAbort) {
				if (queuedTelegramTurns.length > 0) {
					preserveQueuedTurnsAsHistory = true;
				}
				currentAbort();
				updateStatus(ctx);
				await sendTextReply(firstMessage.chat.id, "Aborted current turn.");
			} else {
				await sendTextReply(firstMessage.chat.id, "No active turn.");
			}
			return;
		}

		if (lower === "/compact") {
			if (!ctx.isIdle()) {
				await sendTextReply(firstMessage.chat.id, "Cannot compact while pi is busy. Send \"stop\" first.");
				return;
			}
			ctx.compact({
				onComplete: () => {
					void sendTextReply(firstMessage.chat.id, "Compaction completed.");
				},
				onError: (error) => {
					const message = error instanceof Error ? error.message : String(error);
					void sendTextReply(firstMessage.chat.id, `Compaction failed: ${message}`);
				},
			});
			await sendTextReply(firstMessage.chat.id, "Compaction started.");
			return;
		}

		if (lower === "/status") {
			let totalInput = 0;
			let totalOutput = 0;
			let totalCacheRead = 0;
			let totalCacheWrite = 0;
			let totalCost = 0;

			for (const entry of ctx.sessionManager.getEntries()) {
				if (entry.type !== "message" || entry.message.role !== "assistant") continue;
				totalInput += entry.message.usage.input;
				totalOutput += entry.message.usage.output;
				totalCacheRead += entry.message.usage.cacheRead;
				totalCacheWrite += entry.message.usage.cacheWrite;
				totalCost += entry.message.usage.cost.total;
			}

			const usage = ctx.getContextUsage();
			const lines: string[] = [];
			if (ctx.model) {
				lines.push(`Model: ${ctx.model.provider}/${ctx.model.id}`);
			}
			const tokenParts: string[] = [];
			if (totalInput) tokenParts.push(`↑${formatTokens(totalInput)}`);
			if (totalOutput) tokenParts.push(`↓${formatTokens(totalOutput)}`);
			if (totalCacheRead) tokenParts.push(`R${formatTokens(totalCacheRead)}`);
			if (totalCacheWrite) tokenParts.push(`W${formatTokens(totalCacheWrite)}`);
			if (tokenParts.length > 0) {
				lines.push(`Usage: ${tokenParts.join(" ")}`);
			}
			const usingSubscription = ctx.model ? ctx.modelRegistry.isUsingOAuth(ctx.model) : false;
			if (totalCost || usingSubscription) {
				lines.push(`Cost: $${totalCost.toFixed(3)}${usingSubscription ? " (sub)" : ""}`);
			}
			if (usage) {
				const contextWindow = usage.contextWindow ?? ctx.model?.contextWindow ?? 0;
				const percent = usage.percent !== null ? `${usage.percent.toFixed(1)}%` : "?";
				lines.push(`Context: ${percent}/${formatTokens(contextWindow)}`);
			} else {
				lines.push("Context: unknown");
			}
			if (lines.length === 0) {
				lines.push("No usage data yet.");
			}
			await sendTextReply(firstMessage.chat.id, lines.join("\n"));
			return;
		}

		if (lower === "/help" || lower === "/start") {
			await sendTextReply(
				firstMessage.chat.id,
				`Send me a message and I will forward it to pi. Commands: /status, /compact, /new (start a fresh session), stop.`,
			);
			if (config.allowedUserId === undefined && firstMessage.from) {
				config.allowedUserId = firstMessage.from.id;
				await writeConfig(config);
				updateStatus(ctx);
			}
			return;
		}

		const historyTurns = preserveQueuedTurnsAsHistory ? queuedTelegramTurns.splice(0) : [];
		preserveQueuedTurnsAsHistory = false;
		const turn = await createTelegramTurn(messages, historyTurns);
		queuedTelegramTurns.push(turn);
		dispatchNextTelegramTurn(ctx);
	}

	function dispatchNextTelegramTurn(ctx: ExtensionContext): void {
		const nextTurn = queuedTelegramTurns[0];
		if (!nextTurn || preserveQueuedTurnsAsHistory || activeTelegramTurn || consoleMirror || !pollingController || !ctx.isIdle()) return;
		startTypingLoop(ctx, nextTurn.chatId);
		updateStatus(ctx);
		pi.sendUserMessage(nextTurn.content);
	}

	async function handleAuthorizedTelegramMessage(message: TelegramMessage, ctx: ExtensionContext): Promise<void> {
		if (message.media_group_id) {
			const key = `${message.chat.id}:${message.media_group_id}`;
			const existing = mediaGroups.get(key) ?? { messages: [] };
			existing.messages.push(message);
			if (existing.flushTimer) clearTimeout(existing.flushTimer);
			existing.flushTimer = setTimeout(() => {
				const state = mediaGroups.get(key);
				mediaGroups.delete(key);
				if (!state) return;
				void dispatchAuthorizedTelegramMessages(state.messages, ctx);
			}, TELEGRAM_MEDIA_GROUP_DEBOUNCE_MS);
			mediaGroups.set(key, existing);
			return;
		}

		await dispatchAuthorizedTelegramMessages([message], ctx);
	}

	function canStartNewSession(ctx: ExtensionContext): boolean {
		return ctx.isIdle() && !activeTelegramTurn && !ctx.hasPendingMessages() && queuedTelegramTurns.length === 0 && mediaGroups.size === 0;
	}

	async function handleUpdate(update: TelegramUpdate, ctx: ExtensionContext): Promise<number | undefined> {
		const message = update.message || update.edited_message;
		if (!message || message.chat.type !== "private" || !message.from || message.from.is_bot) return;

		if (config.allowedUserId === undefined) {
			config.allowedUserId = message.from.id;
			await writeConfig(config);
			updateStatus(ctx);
			await sendTextReply(message.chat.id, "Telegram bridge paired with this account.");
		}

		if (message.from.id !== config.allowedUserId) {
			await sendTextReply(message.chat.id, "This bot is not authorized for your account.");
			return;
		}

		const command = message.text?.trim().toLowerCase();
		if (command === "/new" || command === `/${newSessionCommand}`) {
			if (update.edited_message) return;
			if (creatingSession || !canStartNewSession(ctx)) {
				await sendTextReply(message.chat.id, "Pi is busy or has queued messages. Try /new again when it is idle.");
				return;
			}
			return message.chat.id;
		}

		await handleAuthorizedTelegramMessage(message, ctx);
	}

	async function pollLoop(ctx: ExtensionContext, signal: AbortSignal): Promise<number | undefined> {
		if (!config.botToken) return;

		try {
			await callTelegram("deleteWebhook", { drop_pending_updates: false }, { signal });
		} catch {
			// ignore
		}

		if (config.lastUpdateId === undefined) {
			try {
				const updates = await callTelegram<TelegramUpdate[]>("getUpdates", { offset: -1, limit: 1, timeout: 0 }, { signal });
				const last = updates.at(-1);
				if (last) {
					config.lastUpdateId = last.update_id;
					await writeConfig(config);
				}
			} catch {
				// ignore
			}
		}

		while (!signal.aborted) {
			try {
				const updates = await callTelegram<TelegramUpdate[]>(
					"getUpdates",
					{
						offset: config.lastUpdateId !== undefined ? config.lastUpdateId + 1 : undefined,
						limit: 10,
						timeout: 30,
						allowed_updates: ["message", "edited_message"],
					},
					{ signal },
				);
				for (const update of updates) {
					if (signal.aborted) return;
					config.lastUpdateId = update.update_id;
					await writeConfig(config);
					const newSessionChatId = await handleUpdate(update, ctx);
					// Stop at the command. The new poller reads the persisted offset and gets the rest.
					if (newSessionChatId !== undefined) return newSessionChatId;
				}
			} catch (error) {
				if (signal.aborted) return;
				if (error instanceof DOMException && error.name === "AbortError") return;
				const message = error instanceof Error ? error.message : String(error);
				updateStatus(ctx, message);
				await new Promise((resolve) => setTimeout(resolve, 3000));
				updateStatus(ctx);
			}
		}
	}

	function startPolling(
		ctx: ExtensionContext,
		candidate = config,
		prepareConfig: () => Promise<TelegramConfig> = async () => candidate,
	): Promise<boolean> {
		const token = candidate.botToken;
		if (!token || sessionClosing || pollingStop) return Promise.resolve(false);
		if (pollingStart) return pollingStart;
		if (pollingPromise) return Promise.resolve(true);
		connectionBlocked = false;
		pollingStart = (async () => {
			try {
				const botKey = getTelegramBotKey(token);
				if (connectionLock && connectionLock.botKey !== botKey) await releaseConnectionLock();
				connectionLock ??= await tryLockTelegramBot(botKey);
				if (!connectionLock) {
					connectionBlocked = true;
					updateStatus(ctx);
					ctx.ui.notify("Telegram bot is already connected in another Pi session. Run /telegram-disconnect there first.", "warning");
					return false;
				}
				if (sessionClosing || pollingStop) return false;
				const latestConfig = await prepareConfig();
				if (sessionClosing || pollingStop) return false;
				if (!latestConfig.botToken || getTelegramBotKey(latestConfig.botToken) !== botKey) {
					throw new Error("Telegram configuration changed. Try /telegram-connect again.");
				}
				config = latestConfig;
			} catch (error) {
				await releaseConnectionLock();
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Telegram could not connect: ${message}`, "error");
				return false;
			}

			const controller = new AbortController();
			pollingController = controller;
			let handoffPending = false;
			pollingPromise = pollLoop(ctx, controller.signal).then((chatId) => {
				handoffPending = chatId !== undefined;
				return chatId;
			}).finally(async () => {
				// Keep ownership until shutdown hands it off after a Telegram /new.
				if (!handoffPending && !controller.signal.aborted) await releaseConnectionLock();
				pollingPromise = undefined;
				pollingController = undefined;
				updateStatus(ctx);
			});
			// Dispatch only after polling exits: session_shutdown waits for the old poller.
			void pollingPromise.then((chatId) => {
				if (chatId === undefined || controller.signal.aborted || pollingStop || sessionClosing) return;
				newSessionChatId = chatId;
				pi.sendUserMessage(`/${newSessionCommand}`, { expandPromptTemplates: true });
			}).catch(() => undefined);
			updateStatus(ctx);
			return true;
		})().finally(() => { pollingStart = undefined; });
		return pollingStart;
	}

	pi.registerCommand(newSessionCommand, {
		description: "Start a fresh session and keep the Telegram bridge connected",
		handler: async (args, ctx) => {
			if (args.trim() || creatingSession) {
				ctx.ui.notify(args.trim() ? `Usage: /${newSessionCommand}` : "A new session is already starting.", "warning");
				return;
			}

			const chatId = newSessionChatId;
			async function reportNotSwitched(message: string) {
				if (sessionClosing) return;
				ctx.ui.notify(message, "warning");
				if (chatId !== undefined) {
					if (!(await startPolling(ctx))) return;
					dispatchNextTelegramTurn(ctx);
					await sendTextReply(chatId, message, AbortSignal.timeout(CONSOLE_SEND_TIMEOUT_MS));
				}
			}

			creatingSession = true;
			try {
				if (!canStartNewSession(ctx)) {
					await reportNotSwitched("Pi is busy or has queued messages. Try again when it is idle.");
					return;
				}
				const result = await ctx.newSession({
					withSession: async (replacement) => replacement.ui.notify("Started a fresh session.", "info"),
				}).catch(async (error: unknown) => {
					if (sessionClosing) throw error;
					const message = error instanceof Error ? error.message : String(error);
					await reportNotSwitched(`Could not start a fresh session: ${message}`);
				});
				if (result?.cancelled) await reportNotSwitched("New session cancelled.");
			} finally {
				creatingSession = false;
				newSessionChatId = undefined;
			}
		},
	});

	pi.registerTool({
		name: "telegram_attach",
		label: "Telegram Attach",
		description: "Queue one or more local files to be sent with the next Telegram reply.",
		promptSnippet: "Queue local files to be sent with the next Telegram reply.",
		promptGuidelines: [
			"When handling a [telegram] message and the user asked for a file or generated artifact, call telegram_attach with the local path instead of only mentioning the path in text.",
		],
		parameters: Type.Object({
			paths: Type.Array(Type.String({ description: "Local file path to attach" }), { minItems: 1, maxItems: MAX_ATTACHMENTS_PER_TURN }),
		}),
		async execute(_toolCallId, params) {
			if (!activeTelegramTurn) {
				throw new Error("telegram_attach can only be used while replying to an active Telegram turn");
			}
			const added: string[] = [];
			for (const inputPath of params.paths) {
				const stats = await stat(inputPath);
				if (!stats.isFile()) {
					throw new Error(`Not a file: ${inputPath}`);
				}
				if (activeTelegramTurn.queuedAttachments.length >= MAX_ATTACHMENTS_PER_TURN) {
					throw new Error(`Attachment limit reached (${MAX_ATTACHMENTS_PER_TURN})`);
				}
				activeTelegramTurn.queuedAttachments.push({ path: inputPath, fileName: basename(inputPath) });
				added.push(inputPath);
			}
			return {
				content: [{ type: "text", text: `Queued ${added.length} Telegram attachment(s).` }],
				details: { paths: added },
			};
		},
	});

	pi.registerCommand("telegram-setup", {
		description: "Configure Telegram bot token",
		handler: async (_args, ctx) => {
			await promptForConfig(ctx);
		},
	});

	pi.registerCommand("telegram-status", {
		description: "Show Telegram bridge status",
		handler: async (_args, ctx) => {
			const status = [
				`bot: ${config.botUsername ? `@${config.botUsername}` : "not configured"}`,
				`allowed user: ${config.allowedUserId ?? "not paired"}`,
				`polling: ${pollingPromise ? "running" : connectionBlocked ? "stopped (bot in use by another Pi session)" : "stopped"}`,
				`active telegram turn: ${activeTelegramTurn ? "yes" : "no"}`,
				`queued telegram turns: ${queuedTelegramTurns.length}`,
				`pending console replies: ${pendingConsoleReplies}`,
			];
			ctx.ui.notify(status.join(" | "), "info");
		},
	});

	pi.registerCommand("telegram-connect", {
		description: "Start the Telegram bridge in this pi session",
		handler: async (_args, ctx) => {
			if (pollingStart || pollingStop || setupInProgress || creatingSession) {
				ctx.ui.notify("Telegram connection is changing. Try /telegram-status in a moment.", "info");
				return;
			}
			if (pollingPromise) {
				ctx.ui.notify("Telegram is already connected in this Pi session.", "info");
				return;
			}
			const candidate = await readConfig();
			if (!candidate.botToken) {
				await promptForConfig(ctx);
				return;
			}
			// Reload the saved offset after taking ownership, in case the old session just disconnected.
			const started = await startPolling(ctx, candidate, readConfig);
			updateStatus(ctx);
			if (started) ctx.ui.notify("Telegram polling started in this Pi session.", "info");
		},
	});

	pi.registerCommand("telegram-disconnect", {
		description: "Stop the Telegram bridge in this pi session",
		handler: async (_args, ctx) => {
			await stopPolling();
			connectionBlocked = false;
			updateStatus(ctx);
			ctx.ui.notify("Telegram is disconnected in this Pi session.", "info");
		},
	});

	pi.on("session_start", async (event, ctx) => {
		config = await readConfig();
		await mkdir(tempDir, { recursive: true, mode: 0o700 });
		const handoff = processState[connectionHandoffKey];
		if (handoff?.agentDir === agentDir) {
			delete processState[connectionHandoffKey];
			clearTimeout(handoff.releaseTimer);
			const matches = handoff.reason === event.reason && (handoff.reason === "reload"
				? handoff.sessionId === ctx.sessionManager.getSessionId()
				: handoff.targetSessionFile === ctx.sessionManager.getSessionFile());
			if (matches && config.botToken) {
				connectionLock = handoff.lock;
				const started = await startPolling(ctx);
				if (started && handoff.reason === "new" &&
					handoff.replyChatId !== undefined && handoff.replyChatId === config.allowedUserId) {
					void sendTextReply(handoff.replyChatId, "Started a fresh Pi session. Telegram is still connected.",
						AbortSignal.timeout(CONSOLE_SEND_TIMEOUT_MS)).catch(() => undefined);
				}
			} else {
				await handoff.lock?.release();
			}
		}
		updateStatus(ctx);
	});

	pi.on("session_shutdown", async (event, ctx) => {
		sessionClosing = true;
		let handoff: ConnectionHandoff | undefined;
		const lock = connectionLock;
		const connected = pollingController !== undefined;
		if (lock && event.reason === "new" && (connected || newSessionChatId !== undefined)) {
			handoff = { agentDir, lock, reason: "new", targetSessionFile: event.targetSessionFile, replyChatId: newSessionChatId };
		} else if (lock && event.reason === "reload" && connected) {
			handoff = { agentDir, lock, reason: "reload", sessionId: ctx.sessionManager.getSessionId() };
		}
		queuedTelegramTurns = [];
		for (const state of mediaGroups.values()) {
			if (state.flushTimer) clearTimeout(state.flushTimer);
		}
		mediaGroups.clear();
		if (activeTelegramTurn) {
			await clearPreview(activeTelegramTurn.chatId);
		}
		activeTelegramTurn = undefined;
		consoleMirror = undefined;
		currentAbort = undefined;
		preserveQueuedTurnsAsHistory = false;
		await stopPolling(handoff !== undefined);
		// Pi recreates extension instances on /new and /reload; transfer the lock without the poller or token.
		if (handoff && lock && connectionLock === lock) {
			connectionLock = undefined;
			processState[connectionHandoffKey] = handoff;
			// A failed reload (or one that removes this extension) may never start a replacement.
			const pendingHandoff = handoff;
			handoff.releaseTimer = setTimeout(() => {
				pendingHandoff.lock = undefined;
				void lock.release().catch(() => undefined);
			}, CONNECTION_HANDOFF_TIMEOUT_MS);
			handoff.releaseTimer.unref();
		}
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const fromTelegram = event.messageType === "user" && isTelegramPrompt(event.prompt);
		if (fromTelegram) {
			activeTelegramTurn = queuedTelegramTurns.shift();
		} else if (event.messageType === "user" && ctx.mode === "tui") {
			const signal = pollingController?.signal;
			// A user's ID is also the chat ID of their private bot DM.
			const chatId = config.allowedUserId;
			if (signal && !signal.aborted && chatId !== undefined) {
				consoleMirror = { chatId, signal };
			}
		}
		const suffix = fromTelegram
			? `${SYSTEM_PROMPT_SUFFIX}\n- The current user message came from Telegram.`
			: SYSTEM_PROMPT_SUFFIX;
		return {
			systemPrompt: event.systemPrompt + suffix,
		};
	});

	pi.on("agent_start", async (_event, ctx) => {
		currentAbort = () => ctx.abort();
		if (activeTelegramTurn) {
			startTypingLoop(ctx, activeTelegramTurn.chatId);
		} else if (consoleMirror && !consoleMirror.signal.aborted) {
			startTypingLoop(ctx, consoleMirror.chatId);
		}
		updateStatus(ctx);
	});

	pi.on("message_start", async (event, _ctx) => {
		if (!activeTelegramTurn || !isAssistantMessage(event.message)) return;
		if (previewState && (previewState.pendingText.trim().length > 0 || previewState.lastSentText.trim().length > 0)) {
			await finalizePreview(activeTelegramTurn.chatId);
		}
		previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
	});

	pi.on("message_update", async (event, _ctx) => {
		if (!activeTelegramTurn || !isAssistantMessage(event.message)) return;
		if (!previewState) {
			previewState = { mode: draftSupport === "unsupported" ? "message" : "draft", pendingText: "", lastSentText: "" };
		}
		previewState.pendingText = getMessageText(event.message);
		schedulePreviewFlush(activeTelegramTurn.chatId);
	});

	pi.on("message_end", (event, ctx) => {
		const mirror = consoleMirror;
		const message = event.message;
		if (!mirror || mirror.signal.aborted || message.role !== "assistant") return;
		// Record the latest error without sending it yet: Pi may recover automatically.
		mirror.errorMessage = message.stopReason === "error"
			? message.errorMessage?.trim() || "Pi failed while processing the request."
			: undefined;
		if (message.stopReason === "aborted" || message.stopReason === "error") return;
		// Tool-call messages can include visible progress text. Don't wait for the tools
		// or the rest of the run to finish, and don't forward thinking or tool blocks.
		const text = getMessageText(message);
		if (text) queueConsoleReply(mirror, text, ctx);
	});

	pi.on("agent_end", async (event) => {
		const turn = activeTelegramTurn;
		if (!turn) return;
		// Pi emits agent_end for each attempt, including ones it will retry without a new prompt.
		turn.reply = extractAssistantText(event.messages);
		if (turn.reply.stopReason === "error" || turn.reply.stopReason === "aborted") {
			await clearPreview(turn.chatId);
		}
	});

	async function finishTelegramTurn(turn: ActiveTelegramTurn, aborted: boolean): Promise<void> {
		const assistant = turn.reply ?? {};
		if (aborted || assistant.stopReason === "aborted") {
			await clearPreview(turn.chatId);
			return;
		}
		if (assistant.stopReason === "error") {
			await clearPreview(turn.chatId);
			await sendTextReply(turn.chatId, assistant.errorMessage || "Telegram bridge: pi failed while processing the request.");
			return;
		}

		const finalText = assistant.text;
		if (previewState) {
			previewState.pendingText = finalText ?? previewState.pendingText;
		}

		if (finalText && finalText.length <= MAX_MESSAGE_LENGTH) {
			const finalized = await finalizePreview(turn.chatId);
			if (!finalized) await sendTextReply(turn.chatId, finalText);
		} else {
			await clearPreview(turn.chatId);
			if (finalText) {
				await sendTextReply(turn.chatId, finalText);
			} else if (turn.queuedAttachments.length > 0) {
				await sendTextReply(turn.chatId, "Attached requested file(s).");
			}
		}

		await sendQueuedAttachments(turn);
	}

	pi.on("agent_settled", async (event, ctx) => {
		currentAbort = undefined;
		stopTypingLoop();
		const mirror = consoleMirror;
		consoleMirror = undefined;
		try {
			if (activeTelegramTurn) await finishTelegramTurn(activeTelegramTurn, event.aborted);
			if (!event.aborted && mirror?.errorMessage && !mirror.signal.aborted) {
				queueConsoleReply(mirror, mirror.errorMessage, ctx);
			}
		} finally {
			activeTelegramTurn = undefined;
			updateStatus(ctx);
			dispatchNextTelegramTurn(ctx);
		}
	});
}
