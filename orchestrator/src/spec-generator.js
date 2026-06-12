import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export function generate(workspace, task, context, filename = 'spec.md') {
  const lines = [];

  lines.push(`# Task: ${task.title}`);
  lines.push('');

  if (task.body) {
    lines.push('## Description');
    lines.push('');
    lines.push(task.body);
    lines.push('');
  }

  if (context.parents && context.parents.length > 0) {
    lines.push('## Parent Task Results');
    lines.push('');
    for (const p of context.parents) {
      lines.push(`### ${p.title}`);
      lines.push('');
      if (p.latest_run?.summary) {
        lines.push(p.latest_run.summary);
      }
      if (p.latest_run?.metadata) {
        const relevant = {};
        if (p.latest_run.metadata.files_changed) relevant.files_changed = p.latest_run.metadata.files_changed;
        if (p.latest_run.metadata.artifacts) relevant.artifacts = p.latest_run.metadata.artifacts;
        if (Object.keys(relevant).length > 0) {
          lines.push('');
          lines.push('```json');
          lines.push(JSON.stringify(relevant, null, 2));
          lines.push('```');
        }
      }
      lines.push('');
    }
  }

  if (context.prior_attempts && context.prior_attempts.length > 0) {
    lines.push('## Previous Attempts');
    lines.push('');
    for (const attempt of context.prior_attempts) {
      lines.push(`**Attempt ${context.prior_attempts.indexOf(attempt) + 1}** (${attempt.outcome}):`);
      if (attempt.summary) lines.push(`  Summary: ${attempt.summary}`);
      if (attempt.error) lines.push(`  Error: ${attempt.error}`);
      lines.push('');
    }
  }

  if (context.comments && context.comments.length > 0) {
    lines.push('## Comments');
    lines.push('');
    for (const c of context.comments) {
      lines.push(`**${c.author}** (${c.created_at}): ${c.body}`);
    }
    lines.push('');
  }

  lines.push('## Acceptance Criteria');
  lines.push('');
  lines.push('- Complete all work described in the task description');
  lines.push('- Ensure all existing tests pass');
  lines.push('- Follow project conventions and patterns');
  lines.push('- Do not introduce new warnings or errors');
  lines.push('');

  const specPath = join(workspace, filename);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(specPath, lines.join('\n'), 'utf8');

  return specPath;
}
