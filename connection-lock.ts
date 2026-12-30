import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TelegramConnectionLock {
	botKey: string;
	release(): Promise<void>;
}

export function getTelegramBotKey(botToken: string): string {
	const botKey = /^([0-9]+):/.exec(botToken)?.[1];
	if (!botKey) throw new Error("Invalid Telegram bot token.");
	return botKey;
}

// Use OS-backed locks so that a process crash does not leave the bot blocked.
export async function tryLockTelegramBot(botKey: string): Promise<TelegramConnectionLock | undefined> {
	if (process.platform === "win32") {
		const server = createServer((socket) => socket.destroy());
		try {
			await new Promise<void>((resolve, reject) => {
				server.on("error", reject);
				server.listen({ path: `\\\\.\\pipe\\pi-telegram-bot-${botKey}`, exclusive: true }, resolve);
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return undefined;
			throw error;
		}
		server.unref();
		return { botKey, release: () => new Promise((resolve) => server.close(() => resolve())) };
	}

	const lockDir = join(homedir(), ".pi", "telegram-locks");
	await mkdir(lockDir, { recursive: true, mode: 0o700 });
	const { DatabaseSync } = await import("node:sqlite");
	const db = new DatabaseSync(join(lockDir, botKey + ".sqlite"), { timeout: 0 });
	try {
		// Hold a write reservation without changing the database.
		db.exec("BEGIN IMMEDIATE");
	} catch (error) {
		db.close();
		if ((error as { errcode?: number }).errcode === 5) return undefined; // SQLITE_BUSY
		throw error;
	}
	return { botKey, async release() { db.close(); } };
}
