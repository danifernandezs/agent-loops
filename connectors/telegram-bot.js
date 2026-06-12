const BASE_URL = process.env.ORCHESTRATOR_URL || 'http://localhost:3000';
const API_AUTH_TOKEN = process.env.API_AUTH_TOKEN || '';
const TG_MAX_LEN = 4096;
const VALID_STATUSES = new Set(['triage', 'todo', 'ready', 'running', 'blocked', 'done', 'gave_up', 'archived']);
const VALID_ROLES = new Set(['backend', 'frontend', 'qa', 'devops', 'sre', 'security']);
const TASK_ID_RE = /^[a-zA-Z0-9_-]+$/;

const rateLimits = new Map();
function checkRate(chatId) {
  const now = Date.now();
  const last = rateLimits.get(chatId) || 0;
  if (now - last < 2000) return false;
  rateLimits.set(chatId, now);
  return true;
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeSlice(text, max) {
  const s = String(text ?? '');
  if (s.length <= max) return esc(s);
  const cut = s.lastIndexOf(' ', max);
  return esc(s.slice(0, cut > 0 ? cut : max)) + '…';
}

async function api(method, path, body) {
  const url = `${BASE_URL}${path}`;
  const opts = {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(API_AUTH_TOKEN ? { 'Authorization': `Bearer ${API_AUTH_TOKEN}` } : {}),
    },
    signal: AbortSignal.timeout(15000),
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch(url, opts);
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

async function send(bot, chatId, text, opts = {}) {
  try {
    if (text.length <= TG_MAX_LEN) {
      return await bot.sendMessage(chatId, text, { parse_mode: 'HTML', ...opts });
    }
    let remaining = text;
    while (remaining.length > 0) {
      const cut = remaining.length > TG_MAX_LEN
        ? remaining.lastIndexOf('\n', TG_MAX_LEN) || TG_MAX_LEN
        : remaining.length;
      await bot.sendMessage(chatId, remaining.slice(0, cut), { parse_mode: 'HTML', ...opts });
      remaining = remaining.slice(cut);
    }
  } catch (err) {
    try {
      await bot.sendMessage(chatId, text.slice(0, TG_MAX_LEN));
    } catch {}
  }
}

function validateTaskId(id) {
  return TASK_ID_RE.test(id);
}

function sanitizeSpec(raw) {
  const title = String(raw.title ?? '').slice(0, 200);
  if (!title.trim()) return null;
  const out = { title, status: 'triage' };
  if (raw.body) out.body = String(raw.body).slice(0, 4000);
  if (['low', 'medium', 'high'].includes(raw.priority)) out.priority = raw.priority;
  if (raw.repo_url && typeof raw.repo_url === 'string') out.repo_url = raw.repo_url.slice(0, 500);
  if (raw.repo_branch && typeof raw.repo_branch === 'string') out.repo_branch = raw.repo_branch.slice(0, 200);
  if (raw.callback_url && typeof raw.callback_url === 'string') out.callback_url = raw.callback_url.slice(0, 500);
  if (Array.isArray(raw.tasks)) {
    out.tasks = raw.tasks
      .filter(t => t && typeof t === 'object' && t.title)
      .map(t => {
        const sub = { title: String(t.title).slice(0, 200) };
        if (t.body) sub.body = String(t.body).slice(0, 4000);
        if (VALID_ROLES.has(t.assignee)) sub.assignee = t.assignee;
        return sub;
      });
  }
  return out;
}

function fmtTask(t) {
  const statusEmoji = {
    triage: '🔍', todo: '📋', ready: '⏳', running: '🔄',
    blocked: '🚫', done: '✅', gave_up: '❌', archived: '📦',
  };
  const e = statusEmoji[t.status] || '❓';
  const assignee = t.assignee ? ` → ${esc(t.assignee)}` : '';
  return `${e} <code>${esc(t.id)}</code> ${esc(t.title)}${assignee} [${esc(t.status)}]`;
}

function fmtTaskDetail(t) {
  const lines = [
    `<b>${esc(t.title)}</b>`,
    `ID: <code>${esc(t.id)}</code>`,
    `Status: ${esc(t.status)}`,
    `Assignee: ${esc(t.assignee || '—')}`,
    `Priority: ${esc(t.priority)}`,
    `Repo: ${esc(t.repo_url || '—')}`,
  ];
  if (t.body) lines.push(`\n<i>${safeSlice(t.body, 400)}</i>`);

  if (t.parents && t.parents.length > 0) {
    lines.push(`\n<b>Depends on:</b>`);
    for (const p of t.parents) lines.push(`  ↑ <code>${esc(p.id)}</code> ${esc(p.title)} [${esc(p.status)}]`);
  }
  if (t.children && t.children.length > 0) {
    lines.push(`\n<b>Subtasks:</b>`);
    for (const c of t.children) lines.push(`  ${fmtTask(c)}`);
  }
  if (t.active_run) {
    lines.push(`\n<b>Active run:</b> <code>${esc(t.active_run.id)}</code> model=${esc(t.active_run.model)}`);
  }
  if (t.comments && t.comments.length > 0) {
    lines.push(`\n<b>Comments:</b>`);
    for (const c of t.comments.slice(-5)) {
      lines.push(`  <i>${esc(c.author)}: ${safeSlice(c.body, 80)}</i>`);
    }
  }
  return lines.join('\n');
}

function fmtBoardStats(stats) {
  if (!stats) return '📊 <b>Board Status</b>: no data';
  const total = Object.values(stats).reduce((a, b) => a + b, 0);
  return [
    `📊 <b>Board Status</b> (${total} tasks)`,
    '',
    `🔍 Triage: ${stats.triage || 0}`,
    `📋 Todo: ${stats.todo || 0}`,
    `⏳ Ready: ${stats.ready || 0}`,
    `🔄 Running: ${stats.running || 0}`,
    `🚫 Blocked: ${stats.blocked || 0}`,
    `✅ Done: ${stats.done || 0}`,
    `❌ Gave up: ${stats.gave_up || 0}`,
    `📦 Archived: ${stats.archived || 0}`,
  ].join('\n');
}

function fmtHelp() {
  return [
    '<b>Agent Loops Bot</b>',
    '',
    '/status — Board overview with stats',
    '/tasks [status] — List tasks (optional filter: ready, running, done, blocked, ...)',
    '/task id — Task detail with subtasks, runs, comments',
    '/new title — Create task in triage (reply for body)',
    '/decompose id — Decompose a triage task via LLM',
    '/unblock id — Unblock a blocked task',
    '/archive id — Archive a task',
    '/help — This message',
    '',
    '<i>You can also send a JSON spec to create a pre-decomposed task</i>',
  ].join('\n');
}

export function registerHandlers(bot, allowedChats) {
  const isAllowed = allowedChats.length > 0
    ? (chatId) => allowedChats.includes(chatId)
    : () => true;

  bot.onText(/^\/start$/, (msg) => {
    if (!isAllowed(msg.chat.id)) return bot.sendMessage(msg.chat.id, 'Unauthorized');
    send(bot, msg.chat.id, fmtHelp());
  });

  bot.onText(/^\/help$/, (msg) => {
    if (!isAllowed(msg.chat.id)) return bot.sendMessage(msg.chat.id, 'Unauthorized');
    send(bot, msg.chat.id, fmtHelp());
  });

  bot.onText(/^\/status$/, async (msg) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    try {
      const { ok, data } = await api('GET', '/api/boards');
      if (!ok || !data.length) return bot.sendMessage(chatId, 'No boards found');
      let text = '';
      for (const b of data) text += fmtBoardStats(b.stats) + '\n\n';
      send(bot, chatId, text);
    } catch {
      bot.sendMessage(chatId, 'Failed to fetch board status');
    }
  });

  bot.onText(/^\/tasks(?:\s+(\S+))?$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    const status = match[1] || '';
    if (status && !VALID_STATUSES.has(status)) {
      return bot.sendMessage(chatId, `Invalid status. Valid: ${[...VALID_STATUSES].join(', ')}`);
    }
    try {
      const path = status ? `/api/tasks?status=${encodeURIComponent(status)}` : '/api/tasks';
      const { ok, data } = await api('GET', path);
      if (!ok) return bot.sendMessage(chatId, 'Failed to fetch tasks');
      if (data.length === 0) return bot.sendMessage(chatId, 'No tasks found');
      const lines = data.slice(0, 30).map(fmtTask);
      send(bot, chatId, `<b>Tasks</b>${status ? ` (${esc(status)})` : ''} (${data.length}):\n\n` + lines.join('\n'));
    } catch {
      bot.sendMessage(chatId, 'Failed to fetch tasks');
    }
  });

  bot.onText(/^\/task\s+(\S+)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    const taskId = match[1];
    if (!validateTaskId(taskId)) return bot.sendMessage(chatId, 'Invalid task ID format');
    try {
      const { ok, data } = await api('GET', `/api/tasks/${encodeURIComponent(taskId)}`);
      if (!ok) return bot.sendMessage(chatId, `Task not found: ${esc(taskId)}`);
      send(bot, chatId, fmtTaskDetail(data));
    } catch {
      bot.sendMessage(chatId, 'Failed to fetch task');
    }
  });

  bot.onText(/^\/new\s+(.+)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    const title = match[1].trim().slice(0, 200);
    try {
      const { ok, data } = await api('POST', '/api/tasks', {
        title,
        status: 'triage',
        auto_decompose: true,
      });
      if (!ok) return bot.sendMessage(chatId, 'Failed to create task');
      send(bot, chatId,
        `Task created: <code>${esc(data.id)}</code>\n${esc(data.title)}\nStatus: triage\n\nUse /decompose ${esc(data.id)} to split it.`,
      );
    } catch {
      bot.sendMessage(chatId, 'Failed to create task');
    }
  });

  bot.onText(/^\/decompose\s+(\S+)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    const taskId = match[1];
    if (!validateTaskId(taskId)) return bot.sendMessage(chatId, 'Invalid task ID format');
    try {
      const loading = await bot.sendMessage(chatId, `⏳ Decomposing <code>${esc(taskId)}</code>...`, { parse_mode: 'HTML' });
      const { ok, data } = await api('POST', `/api/tasks/${encodeURIComponent(taskId)}/decompose`);
      if (!ok) {
        bot.deleteMessage(chatId, loading.message_id).catch(() => {});
        return bot.sendMessage(chatId, 'Decomposition failed');
      }
      const lines = (data.subtasks || []).map((s, i) =>
        `${i + 1}. <code>${esc(s.id)}</code> ${esc(s.title)} → ${esc(s.assignee || '—')}`
      );
      bot.deleteMessage(chatId, loading.message_id).catch(() => {});
      send(bot, chatId, `Decomposed into ${data.decomposed} subtasks:\n\n${lines.join('\n')}`);
    } catch {
      bot.sendMessage(chatId, 'Decomposition failed');
    }
  });

  bot.onText(/^\/unblock\s+(\S+)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    const taskId = match[1];
    if (!validateTaskId(taskId)) return bot.sendMessage(chatId, 'Invalid task ID format');
    try {
      const { ok } = await api('POST', `/api/tasks/${encodeURIComponent(taskId)}/unblock`);
      if (!ok) return bot.sendMessage(chatId, 'Failed to unblock task');
      send(bot, chatId, `Unblocked: <code>${esc(taskId)}</code> → ready`);
    } catch {
      bot.sendMessage(chatId, 'Failed to unblock task');
    }
  });

  bot.onText(/^\/archive\s+(\S+)$/, async (msg, match) => {
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return bot.sendMessage(chatId, 'Unauthorized');
    if (!checkRate(chatId)) return;
    const taskId = match[1];
    if (!validateTaskId(taskId)) return bot.sendMessage(chatId, 'Invalid task ID format');
    try {
      const { ok } = await api('POST', `/api/tasks/${encodeURIComponent(taskId)}/archive`);
      if (!ok) return bot.sendMessage(chatId, 'Failed to archive task');
      send(bot, chatId, `Archived: <code>${esc(taskId)}</code>`);
    } catch {
      bot.sendMessage(chatId, 'Failed to archive task');
    }
  });

  bot.on('message', async (msg) => {
    if (!msg.text || msg.text.startsWith('/')) return;
    const chatId = msg.chat.id;
    if (!isAllowed(chatId)) return;

    if (msg.reply_to_message) {
      const replied = msg.reply_to_message.text || '';
      const idMatch = replied.match(/<code>([a-zA-Z0-9_-]+)<\/code>/) || replied.match(/`([a-zA-Z0-9_-]+)`/);
      if (idMatch) {
        const taskId = idMatch[1];
        if (!validateTaskId(taskId)) return bot.sendMessage(chatId, 'Invalid task ID in replied message');
        try {
          const { ok, data } = await api('GET', `/api/tasks/${encodeURIComponent(taskId)}`);
          if (ok) {
            const bodyText = msg.text.slice(0, 4000);
            await api('POST', '/api/tasks', {
              title: data.title,
              body: bodyText,
              status: data.status,
              assignee: data.assignee,
              repo_url: data.repo_url,
              repo_branch: data.repo_branch,
              callback_url: data.callback_url,
              board_id: data.board_id,
            });
            send(bot, chatId, `Added body comment to task <code>${esc(taskId)}</code>.`);
            return;
          }
        } catch {
          bot.sendMessage(chatId, 'Failed to update task body');
          return;
        }
      }
    }

    let spec;
    try {
      spec = JSON.parse(msg.text);
    } catch {
      return;
    }

    if (!checkRate(chatId)) return;
    const sanitized = sanitizeSpec(spec);
    if (!sanitized) return bot.sendMessage(chatId, 'JSON must include a "title" field');

    try {
      const { ok, data } = await api('POST', '/api/tasks', sanitized);
      if (!ok) return bot.sendMessage(chatId, 'Failed to create task from spec');

      if (sanitized.tasks && sanitized.tasks.length > 0) {
        const childTasks = data.children || [];
        const lines = childTasks.length > 0
          ? childTasks.map(fmtTask)
          : [`<code>${esc(data.id)}</code> ${esc(data.title)}`];
        const count = childTasks.length || sanitized.tasks.length;
        send(bot, chatId, `Created with ${count} subtasks:\n\n${lines.join('\n')}`);
      } else {
        send(bot, chatId, `Task created: <code>${esc(data.id)}</code> ${esc(data.title)}`);
      }
    } catch {
      bot.sendMessage(chatId, 'Failed to create task from spec');
    }
  });
}
