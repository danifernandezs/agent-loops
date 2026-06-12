import TelegramBot from 'node-telegram-bot-api';
import { registerHandlers } from './telegram-bot.js';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const ALLOWED_CHATS = (process.env.TELEGRAM_ALLOWED_CHATS || '').split(',').filter(Boolean).map(Number);
const ORCHESTRATOR_URL = process.env.ORCHESTRATOR_URL || 'http://localhost:3000';

if (!TOKEN) {
  console.error('[telegram] TELEGRAM_BOT_TOKEN not set');
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });
registerHandlers(bot, ALLOWED_CHATS);

console.log(`[telegram] bot started (orchestrator: ${ORCHESTRATOR_URL}, allowed chats: ${ALLOWED_CHATS.length || 'all'})`);
