import { init } from './board.js';
import { start } from './dispatcher.js';
import { watchFile } from './queue-watcher.js';
import { getConfig } from './llm.js';
import { startApi } from './api.js';
import { notify } from './notifier.js';

const DB_PATH = process.env.DB_PATH || '/opt/agent-loops/data/board.db';
const QUEUE_DIR = process.env.QUEUE_DIR || '/opt/agent-loops/queue';

export async function main() {
  const { baseUrl, provider, roles } = getConfig();
  console.log(`[main] LLM config: endpoint=${baseUrl} provider=${provider}`);
  for (const [role, cfg] of Object.entries(roles)) {
    console.log(`[main] ${role}: model=${cfg.model} maxTokens=${cfg.maxTokens} temperature=${cfg.temperature}`);
  }

  console.log('[main] initializing board database:', DB_PATH);
  const db = init(DB_PATH);

  console.log('[main] starting queue watcher:', QUEUE_DIR);
  watchFile(db, QUEUE_DIR);

  console.log('[main] starting API server');
  startApi(db, process.env.API_PORT || 3000);

  console.log('[main] starting dispatcher');
  await start(db);
}

main().catch(err => {
  console.error('[main] fatal:', err);
  process.exit(1);
});
