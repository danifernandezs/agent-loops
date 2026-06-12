import { readdirSync, readFileSync, renameSync, mkdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import * as board from './board.js';

let watching = false;

export function watchFile(db, queueDir) {
  if (watching) return;
  watching = true;

  processQueue(db, queueDir);

  try {
    watch(queueDir, (eventType, filename) => {
      if (filename && filename.endsWith('.json')) {
        setTimeout(() => processFile(db, queueDir, filename), 500);
      }
    });
  } catch {}
}

function processQueue(db, queueDir) {
  let files;
  try {
    files = readdirSync(queueDir).filter(f => f.endsWith('.json')).sort();
  } catch {
    return;
  }

  for (const f of files) {
    processFile(db, queueDir, f);
  }
}

function processFile(db, queueDir, filename) {
  const filePath = join(queueDir, filename);

  let spec;
  try {
    const raw = readFileSync(filePath, 'utf8');
    spec = JSON.parse(raw);
  } catch (err) {
    console.error(`[queue] invalid JSON in ${filename}:`, err.message);
    return;
  }

  if (spec.tasks && Array.isArray(spec.tasks) && spec.tasks.length > 0) {
    processPreDecomposed(db, spec, filename);
  } else {
    processTriage(db, spec, filename);
  }

  try {
    const processedDir = join(queueDir, 'processed');
    try {
      readdirSync(processedDir);
    } catch {
      mkdirSync(processedDir, { recursive: true });
    }
    renameSync(filePath, join(processedDir, filename));
  } catch {}
}

function processTriage(db, spec, filename) {
  const task = board.createTask(db, {
    title: spec.title || filename.replace('.json', ''),
    body: spec.body || spec.description || '',
    status: 'triage',
    priority: spec.priority ?? 2,
    tenant: spec.tenant || null,
    repo_url: spec.repo_url || spec.repo || null,
    repo_branch: spec.repo_branch || spec.base_branch || 'main',
    assignee: spec.assignee || null,
    idempotency_key: spec.idempotency_key || `queue:${filename}`,
    auto_decompose: spec.auto_decompose ?? 1,
    board_id: spec.board_id || 1,
  });

  console.log(`[queue] created triage task ${task.id}: ${task.title}`);
}

function processPreDecomposed(db, spec, filename) {
  const rootIdemKey = spec.idempotency_key || `queue:${filename}`;

  const root = board.createTask(db, {
    title: spec.title || filename.replace('.json', ''),
    body: spec.body || spec.description || '',
    status: 'running',
    priority: spec.priority ?? 2,
    tenant: spec.tenant || null,
    repo_url: spec.repo_url || spec.repo || null,
    repo_branch: spec.repo_branch || spec.base_branch || 'main',
    idempotency_key: rootIdemKey,
    auto_decompose: 0,
    board_id: spec.board_id || 1,
  });

  const titleToId = {};

  for (const t of spec.tasks) {
    const child = board.createTask(db, {
      title: t.title,
      body: t.body || '',
      assignee: t.assignee || 'backend',
      status: 'todo',
      priority: t.priority ?? 2,
      parent_id: root.id,
      board_id: spec.board_id || 1,
      tenant: spec.tenant || null,
      repo_url: spec.repo_url || spec.repo || null,
      repo_branch: spec.repo_branch || spec.base_branch || 'main',
      auto_decompose: 0,
      idempotency_key: t.idempotency_key || `${root.id}:${t.title}`,
    });
    titleToId[t.title] = child.id;
  }

  if (spec.tasks) {
    for (const t of spec.tasks) {
      if (t.depends_on && Array.isArray(t.depends_on)) {
        const childId = titleToId[t.title];
        for (const depTitle of t.depends_on) {
          const depId = titleToId[depTitle];
          if (depId && depId !== childId) {
            try {
              board.addLink(db, depId, childId);
            } catch {}
          }
        }
      }
    }
  }

  board.emitEvent(db, root.id, 'ingested', { child_count: spec.tasks.length, source: filename });
  console.log(`[queue] created root ${root.id} with ${spec.tasks.length} subtasks`);
}

export { processQueue, processFile };
