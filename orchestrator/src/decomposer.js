import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as board from './board.js';
import { callLLM, getRoleConfig } from './llm.js';

const PROFILES_DIR = process.env.PROFILES_DIR || '/opt/agent-loops/agents/profiles';

function loadProfiles() {
  const profiles = [];
  try {
    const files = readdirSync(PROFILES_DIR).filter(f => f.endsWith('.md'));
    for (const f of files) {
      const content = readFileSync(join(PROFILES_DIR, f), 'utf8');
      const name = f.replace('.md', '');
      const descMatch = content.match(/description:\s*"([^"]+)"/);
      profiles.push({
        name,
        description: descMatch ? descMatch[1] : name,
      });
    }
  } catch {}
  if (profiles.length === 0) {
    profiles.push(
      { name: 'backend', description: 'Backend developer' },
      { name: 'frontend', description: 'Frontend developer' },
      { name: 'qa', description: 'QA engineer (checker)' },
      { name: 'devops', description: 'DevOps engineer' },
      { name: 'sre', description: 'SRE engineer' },
      { name: 'security', description: 'Security engineer (checker)' },
    );
  }
  return profiles.sort((a, b) => a.name.localeCompare(b.name));
}

function buildPrompt(task, profiles) {
  const profileList = profiles.map(p => `- **${p.name}**: ${p.description}`).join('\n');

  return `You are a task decomposition assistant for the agent-loops orchestration system.

Given a triage task and a list of available agent profiles, produce a set of subtasks that can be distributed to those agents.

## Available Agent Profiles

${profileList}

## Triage Task

Title: ${task.title}
Body:
${task.body || '(no description provided)'}

## Output Format

Respond with ONLY a JSON array. Each element must be an object with the following fields:

| Field        | Type          | Description                                                |
|--------------|---------------|------------------------------------------------------------|
| title        | string        | Short descriptive title for the subtask                    |
| body         | string        | Detailed instructions for the agent                        |
| assignee     | string        | Exact profile name from the available profiles list        |
| priority     | integer       | 0 (critical) through 4 (low)                               |
| depends_on   | string[]      | Array of task titles this subtask depends on (empty if none) |

## Rules

1. **Makers run in parallel.** Any subtask assigned to a maker-role agent (frontend, backend, infra, etc.) should have no dependency on other maker subtasks unless there is a genuine technical reason.
2. **Checkers run after makers.** Subtasks assigned to checker-role agents (qa, security, review) MUST depend on the maker subtasks whose output they verify.
3. **Priority ordering.** Assign priority 0 to tasks that unblock the most other tasks. Assign priority 4 to nice-to-have or low-impact tasks.
4. **Simple tasks.** If the triage task can be completed by a single agent in one pass, return an array with exactly one subtask.
5. **No circular dependencies.** Ensure the dependency graph is a DAG. If a circular dependency is detected, break it by removing the weakest link.
6. **Complete coverage.** The set of subtasks must fully cover all work described in the triage task body.
7. **Unique titles.** Every subtask title must be unique within the returned array so that depends_on references are unambiguous.`;
}

function parseResponse(text, profiles) {
  const profileNames = new Set(profiles.map(p => p.name));
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start === -1 || end === -1) return null;

  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }

  if (!Array.isArray(parsed) || parsed.length === 0) return null;

  const titles = new Set(parsed.map(t => t.title));
  const valid = [];

  for (const item of parsed) {
    if (!item.title || typeof item.title !== 'string') continue;
    if (!item.body || typeof item.body !== 'string') continue;
    if (!item.assignee || !profileNames.has(item.assignee)) continue;
    if (item.priority === undefined || typeof item.priority !== 'number') item.priority = 2;
    item.priority = Math.max(0, Math.min(4, Math.round(item.priority)));
    if (!Array.isArray(item.depends_on)) item.depends_on = [];
    item.depends_on = item.depends_on.filter(
      d => typeof d === 'string' && d !== item.title && titles.has(d)
    );
    valid.push(item);
  }

  return valid.length > 0 ? valid : null;
}

async function callDecomposerLLM(prompt) {
  const { model, maxTokens, temperature } = getRoleConfig('decomposer');
  return callLLM({
    model,
    messages: [{ role: 'user', content: prompt }],
    maxTokens,
    temperature,
  });
}

export async function decompose(db, task) {
  const profiles = loadProfiles();
  const defaultAgent = profiles[0]?.name || 'backend';

  board.updateTask(db, task.id, { status: 'running' });
  board.emitEvent(db, task.id, 'decomposing', {});

  let subtasks;
  try {
    const prompt = buildPrompt(task, profiles);
    const response = await callDecomposerLLM(prompt);
    subtasks = parseResponse(response, profiles);
  } catch (err) {
    board.addComment(db, task.id, 'system', `Decomposer LLM call failed: ${err.message}`);
  }

  if (!subtasks) {
    subtasks = [
      {
        title: task.title,
        body: task.body || '',
        assignee: defaultAgent,
        priority: 2,
        depends_on: [],
      },
    ];
    board.addComment(db, task.id, 'system', 'Decomposer fell back to single-task mode');
  }

  const titleToId = {};
  for (const st of subtasks) {
    const child = board.createTask(db, {
      title: st.title,
      body: st.body,
      assignee: st.assignee,
      status: 'todo',
      priority: st.priority,
      parent_id: task.id,
      board_id: task.board_id,
      tenant: task.tenant,
      repo_url: task.repo_url,
      repo_branch: task.repo_branch,
      auto_decompose: 0,
      idempotency_key: `${task.id}-${st.title}`,
    });
    titleToId[st.title] = child.id;
  }

  for (const st of subtasks) {
    const childId = titleToId[st.title];
    for (const depTitle of st.depends_on) {
      const depId = titleToId[depTitle];
      if (depId && depId !== childId) {
        try {
          board.addLink(db, depId, childId);
        } catch {}
      }
    }
  }

  board.updateTask(db, task.id, {
    status: 'running',
    auto_decompose: 0,
  });
  board.emitEvent(db, task.id, 'decomposed', { child_count: subtasks.length });

  return subtasks;
}
