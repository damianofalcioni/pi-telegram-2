import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomInt } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { getTelegramBotKey, tryLockTelegramBot } from "../connection-lock.ts";

if (process.argv[2] === "lock-worker") {
	const lock = await tryLockTelegramBot(process.argv[3]);
	if (lock) {
		process.once("message", async () => {
			await lock.release();
			process.disconnect();
		});
	}
	process.send(Boolean(lock), () => {
		if (!lock) process.disconnect();
	});
} else {
	test("different tokens for the same bot use the same lock key", () => {
		assert.equal(getTelegramBotKey("123:first"), getTelegramBotKey("123:second"));
		assert.throws(() => getTelegramBotKey("invalid"), /Invalid Telegram bot token/);
	});

	test("only one process can own a bot; disconnect or crash releases it", { timeout: 15_000 }, async () => {
		const home = await mkdtemp(join(tmpdir(), "pi-telegram-lock-test-"));
		const children = [];
		const bot = randomInt(1_000_000_000, 9_000_000_000);
		async function start(key) {
			const child = fork(fileURLToPath(import.meta.url), ["lock-worker", String(key)], {
				env: { ...process.env, HOME: home },
				execArgv: [],
			});
			const exit = once(child, "exit");
			children.push({ child, exit });
			const [locked] = await Promise.race([once(child, "message"), exit.then(() => {
				throw new Error("Lock worker exited before sending its result");
			})]);
			return { child, exit, locked };
		}

		try {
			const contenders = await Promise.all([start(bot), start(bot)]);
			assert.equal(contenders.filter(({ locked }) => locked).length, 1);
			const owner = contenders.find(({ locked }) => locked);
			const otherBot = await start(bot + 1);
			assert.equal(otherBot.locked, true);

			owner.child.send("disconnect");
			await owner.exit;
			const takeover = await start(bot);
			assert.equal(takeover.locked, true);
			takeover.child.kill("SIGKILL");
			await takeover.exit;
			const afterCrash = await start(bot);
			assert.equal(afterCrash.locked, true);
		} finally {
			for (const { child } of children) child.kill();
			await Promise.allSettled(children.map(({ exit }) => exit));
			await rm(home, { recursive: true, force: true });
		}
	});
}
