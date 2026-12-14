-- Discord убран: остаются только каналы со своим Telegram-ботом, поэтому вид канала больше не нужен
DELETE FROM `notify_channels` WHERE `kind` <> 'telegram_bot';--> statement-breakpoint
DROP TABLE `discord_queue`;--> statement-breakpoint
ALTER TABLE `notify_channels` DROP COLUMN `kind`;
