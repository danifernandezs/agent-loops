import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generate } from '../src/spec-generator.js';

let workspace;

beforeEach(() => {
  workspace = join(tmpdir(), `spec-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe('generate', () => {
  it('generates spec.md with title and acceptance criteria', () => {
    const path = generate(workspace, { title: 'My Task' }, {});
    assert.equal(path, join(workspace, 'spec.md'));
    const content = readFileSync(path, 'utf8');
    assert.ok(content.startsWith('# Task: My Task'));
    assert.ok(content.includes('## Acceptance Criteria'));
    assert.ok(content.includes('- Complete all work described in the task description'));
  });

  it('includes task body when present', () => {
    generate(workspace, { title: 'T', body: 'This is the body text.' }, {});
    const content = readFileSync(join(workspace, 'spec.md'), 'utf8');
    assert.ok(content.includes('## Description'));
    assert.ok(content.includes('This is the body text.'));
  });

  it('includes parent task results with summary', () => {
    generate(workspace, { title: 'T' }, {
      parents: [{ title: 'Parent A', latest_run: { summary: 'Parent did stuff' } }],
    });
    const content = readFileSync(join(workspace, 'spec.md'), 'utf8');
    assert.ok(content.includes('## Parent Task Results'));
    assert.ok(content.includes('### Parent A'));
    assert.ok(content.includes('Parent did stuff'));
  });

  it('includes parent task metadata (files_changed, artifacts)', () => {
    generate(workspace, { title: 'T' }, {
      parents: [{
        title: 'P',
        latest_run: {
          metadata: {
            files_changed: ['a.js', 'b.js'],
            artifacts: ['build/output.js'],
          },
        },
      }],
    });
    const content = readFileSync(join(workspace, 'spec.md'), 'utf8');
    assert.ok(content.includes('"files_changed"'));
    assert.ok(content.includes('a.js'));
    assert.ok(content.includes('"artifacts"'));
    assert.ok(content.includes('build/output.js'));
  });

  it('includes prior attempts', () => {
    generate(workspace, { title: 'T' }, {
      prior_attempts: [
        { outcome: 'failed', summary: 'timeout', error: 'exceeded 60s' },
      ],
    });
    const content = readFileSync(join(workspace, 'spec.md'), 'utf8');
    assert.ok(content.includes('## Previous Attempts'));
    assert.ok(content.includes('**Attempt 1** (failed):'));
    assert.ok(content.includes('Summary: timeout'));
    assert.ok(content.includes('Error: exceeded 60s'));
  });

  it('includes comments', () => {
    generate(workspace, { title: 'T' }, {
      comments: [
        { author: 'alice', created_at: '2025-01-01', body: 'looks good' },
      ],
    });
    const content = readFileSync(join(workspace, 'spec.md'), 'utf8');
    assert.ok(content.includes('## Comments'));
    assert.ok(content.includes('**alice** (2025-01-01): looks good'));
  });

  it('handles empty context', () => {
    generate(workspace, { title: 'Empty Task' }, {});
    const content = readFileSync(join(workspace, 'spec.md'), 'utf8');
    assert.ok(content.includes('# Task: Empty Task'));
    assert.ok(content.includes('## Acceptance Criteria'));
    assert.ok(!content.includes('## Description'));
    assert.ok(!content.includes('## Parent Task Results'));
    assert.ok(!content.includes('## Previous Attempts'));
    assert.ok(!content.includes('## Comments'));
  });

  it('creates workspace directory if it does not exist', () => {
    const deep = join(workspace, 'a', 'b', 'c');
    assert.ok(!existsSync(deep));
    const path = generate(deep, { title: 'Nested' }, {});
    assert.ok(existsSync(deep));
    assert.ok(existsSync(path));
    const content = readFileSync(path, 'utf8');
    assert.ok(content.includes('# Task: Nested'));
  });
});
