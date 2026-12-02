import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeProjects } from '../web/assets/claude-view.js';

test('projects: most recent activity first, needing-you does not jump', () => {
  const s = (id, last, o = {}) => ({ id, title: id, project: id, role: 'manager', status: 'idle', pending: 0, runner: 'ct105', created_at: 1, last_activity: last, ...o });
  const ov = { sessions: [
    s('old-asking', 100, { pending: 1 }),
    s('new', 300),
    s('team', 200),
    { id: 'w', parent_id: 'team', role: 'worker', title: 'w', project: 'team', status: 'running', team_state: 'working', runner: 'ct105', created_at: 2, last_activity: 400 },
  ] };
  assert.deepEqual(homeProjects(ov).map((t) => t.manager.id), ['new', 'team', 'old-asking']);
});
