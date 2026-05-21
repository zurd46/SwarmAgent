#!/usr/bin/env node
import { Command } from 'commander';
import { writeFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { swarmagentDir, workspaceRoot } from '../shared/paths.js';

// Force a tight umask before any file/dir is touched: 0o077 means new files
// land 0600 and new dirs 0700, even when the underlying writer (better-sqlite3
// native open(2), JSON state dumps, etc.) doesn't pass an explicit mode.
process.umask(0o077);
import {
  registerAgent,
  heartbeat,
  listAgents,
  getAgent,
  stopAgent,
  logActivity,
  recentActivity,
  setStatus,
} from '../core/registry.js';
import {
  createTask,
  listTasks,
  getTask,
  claimTask,
  claimNextPending,
  startTask,
  completeTask,
  failTask,
  releaseTask,
  blockTask,
  cancelTask,
} from '../core/tasks.js';
import {
  acquireLock,
  releaseLock,
  releaseAllLocksForAgent,
  listLocks,
  findLock,
  LockError,
} from '../core/locks.js';
import { addKnowledge, listKnowledge, searchKnowledge } from '../core/knowledge.js';
import { sendMessage, inboxFor, markRead } from '../core/messages.js';
import { listFileChanges, changesForAgent, changesForTask } from '../core/diffs.js';
import type { TaskStatus } from '../shared/types.js';

const program = new Command();
program
  .name('coord')
  .description('SwarmAgent coordinator — instance-side CLI for multi-agent orchestration')
  .version('0.1.0');

// ---------- agent identity ----------

interface AgentIdentity {
  id: string;
  name: string;
}

function identityPath(): string {
  return join(swarmagentDir(), 'agents', `${currentAgentId()}.json`);
}

function currentAgentId(): string {
  const fromEnv = process.env.SWARMAGENT_AGENT_ID;
  if (!fromEnv) {
    throw new Error(
      'SWARMAGENT_AGENT_ID is not set. Either run inside a SwarmAgent-spawned tmux session, or pass --agent <id>.',
    );
  }
  return fromEnv;
}

function persistIdentity(id: string, name: string): void {
  const dir = join(swarmagentDir(), 'agents');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort
  }
  const file = join(dir, `${id}.json`);
  writeFileSync(file, JSON.stringify({ id, name }, null, 2));
  try {
    chmodSync(file, 0o600);
  } catch {
    // best-effort
  }
}

function requireAgentOpt(opts: { agent?: string }): string {
  const id = opts.agent ? opts.agent : currentAgentId();
  return validateAgentId(id, '--agent');
}

// ---------- boundary validation ----------
// All validators must throw via err() (which exits) when input is malformed.
// They run on the user-controlled CLI surface so the rest of the code (DB,
// filesystem) only sees normalized, bounded values.

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MESSAGE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const KNOWLEDGE_KINDS = ['finding', 'decision', 'warning', 'snippet', 'reference'] as const;
const TASK_STATUSES = [
  'pending',
  'claimed',
  'in_progress',
  'blocked',
  'done',
  'failed',
  'cancelled',
] as const;
const AGENT_STATUSES = ['idle', 'busy', 'stale', 'stopped'] as const;

const MAX_TITLE_LEN = 500;
const MAX_REASON_LEN = 2_000;
const MAX_CONTENT_LEN = 200_000;
const MAX_TAGS_LEN = 2_000;
const MAX_NAME_LEN = 200;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

function validateAgentId(id: string, flag = 'agent id'): string {
  if (!AGENT_ID_RE.test(id)) {
    err(`${flag} must match ${AGENT_ID_RE} (got ${JSON.stringify(id).slice(0, 80)})`);
  }
  return id;
}

function validateTaskId(id: string, flag = 'task id'): string {
  if (!TASK_ID_RE.test(id)) {
    err(`${flag} must match ${TASK_ID_RE} (got ${JSON.stringify(id).slice(0, 80)})`);
  }
  return id;
}

function validateString(value: string, flag: string, max: number): string {
  if (typeof value !== 'string') err(`${flag} must be a string`);
  if (value.length > max) err(`${flag} exceeds max length of ${max} chars`);
  if (value.includes('\0')) err(`${flag} must not contain NUL bytes`);
  return value;
}

function validatePositiveInt(value: string, flag: string, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
    err(`${flag} must be a positive integer`);
  }
  if (n > max) err(`${flag} must be <= ${max}`);
  return n;
}

function validateEnum<T extends string>(
  value: string,
  allowed: readonly T[],
  flag: string,
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    err(`${flag} must be one of: ${allowed.join('|')}`);
  }
  return value as T;
}

function parseTagsCsv(csv: string): string[] {
  if (!csv) return [];
  validateString(csv, '--tags', MAX_TAGS_LEN);
  return csv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((t) => {
      if (t.length > 64) err('individual tag exceeds 64 chars');
      if (/[\0,]/.test(t)) err('tags must not contain commas or NUL bytes');
      return t;
    });
}

function ok(data: unknown): void {
  if (process.env.SWARMAGENT_JSON === '1') {
    console.log(JSON.stringify(data));
  } else if (typeof data === 'string') {
    console.log(data);
  } else {
    console.log(JSON.stringify(data, null, 2));
  }
}

function err(message: string, code = 1): never {
  if (process.env.SWARMAGENT_JSON === '1') {
    console.error(JSON.stringify({ error: message }));
  } else {
    console.error(`error: ${message}`);
  }
  process.exit(code);
}

// ---------- register / heartbeat ----------

program
  .command('register')
  .description('Register (or re-register) this instance with the coordinator')
  .requiredOption('--id <id>', 'agent id (typically from SWARMAGENT_AGENT_ID)')
  .requiredOption('--name <name>', 'human-readable name')
  .option('--tmux <session>', 'tmux session name')
  .option('--meta <json>', 'arbitrary metadata as JSON string')
  .action((opts) => {
    const id = validateAgentId(opts.id, '--id');
    const name = validateString(opts.name, '--name', MAX_NAME_LEN);
    const tmux = opts.tmux
      ? validateString(opts.tmux, '--tmux', MAX_NAME_LEN)
      : null;
    let meta: Record<string, unknown> | null = null;
    if (opts.meta) {
      try {
        const parsed = JSON.parse(opts.meta);
        if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
          err('--meta must be a JSON object');
        }
        meta = parsed as Record<string, unknown> | null;
      } catch {
        err('--meta must be valid JSON');
      }
    }
    const agent = registerAgent({
      id,
      name,
      workspace: workspaceRoot(),
      tmux_session: tmux,
      pid: process.ppid ?? null,
      meta,
    });
    persistIdentity(agent.id, agent.name);
    ok(agent);
  });

program
  .command('heartbeat')
  .description('Send a heartbeat so the coordinator knows this agent is alive')
  .option('--agent <id>', 'agent id (defaults to SWARMAGENT_AGENT_ID)')
  .option('--status <s>', 'optional status: idle|busy|stale|stopped')
  .action((opts) => {
    const id = requireAgentOpt(opts);
    const status = opts.status
      ? validateEnum(opts.status, AGENT_STATUSES, '--status')
      : undefined;
    heartbeat(id, status);
    ok({ ok: true, id, ts: Date.now() });
  });

program
  .command('whoami')
  .description('Print the current agent identity')
  .option('--agent <id>', 'agent id')
  .action((opts) => {
    const id = requireAgentOpt(opts);
    const a = getAgent(id);
    if (!a) err(`agent ${id} not registered`);
    ok(a);
  });

program
  .command('stop')
  .description('Mark agent as stopped, release all locks, unclaim tasks')
  .option('--agent <id>', 'agent id')
  .action((opts) => {
    const id = requireAgentOpt(opts);
    stopAgent(id);
    ok({ ok: true });
  });

program
  .command('agents')
  .description('List all known agents')
  .action(() => ok(listAgents()));

// ---------- tasks ----------

const task = program.command('task').description('Task board operations');

task
  .command('create')
  .description('Create a new pending task')
  .requiredOption('--title <title>', 'task title')
  .option('--desc <description>', 'task description', '')
  .option('--tags <tags>', 'comma-separated tags', '')
  .option('--parent <task_id>', 'parent task id')
  .action((opts) => {
    const title = validateString(opts.title, '--title', MAX_TITLE_LEN);
    const desc = validateString(opts.desc ?? '', '--desc', MAX_CONTENT_LEN);
    const parent = opts.parent ? validateTaskId(opts.parent, '--parent') : null;
    const t = createTask({
      title,
      description: desc,
      tags: parseTagsCsv(opts.tags ?? ''),
      parent_task_id: parent,
    });
    ok(t);
  });

task
  .command('list')
  .description('List tasks')
  .option('--status <s>', 'filter by status')
  .option('--mine', 'only tasks claimed by the current agent')
  .option('--agent <id>', 'agent id (with --mine)')
  .action((opts) => {
    const filter: { status?: TaskStatus; claimed_by?: string } = {};
    if (opts.status) filter.status = validateEnum(opts.status, TASK_STATUSES, '--status');
    if (opts.mine) filter.claimed_by = requireAgentOpt(opts);
    ok(listTasks(filter));
  });

task
  .command('show <id>')
  .description('Show a single task')
  .action((id) => {
    const taskId = validateTaskId(id);
    const t = getTask(taskId);
    if (!t) err(`no such task ${taskId}`);
    ok(t);
  });

task
  .command('claim <id>')
  .description('Atomically claim a pending task')
  .option('--agent <id>', 'agent id')
  .action((id, opts) => {
    const taskId = validateTaskId(id);
    const agentId = requireAgentOpt(opts);
    const claimed = claimTask(taskId, agentId);
    if (!claimed) err(`could not claim ${taskId} (already taken or not pending)`, 2);
    ok(claimed);
  });

task
  .command('next')
  .description('Atomically pull the next pending task from the queue')
  .option('--agent <id>', 'agent id')
  .option('--tag <tag>', 'restrict to tasks with this tag')
  .action((opts) => {
    const agentId = requireAgentOpt(opts);
    const tag = opts.tag ? parseTagsCsv(opts.tag)[0] : undefined;
    const claimed = claimNextPending(agentId, tag);
    if (!claimed) err('no pending tasks available', 3);
    ok(claimed);
  });

task
  .command('start <id>')
  .description('Mark a claimed task as in_progress')
  .option('--agent <id>', 'agent id')
  .action((id, opts) => {
    const taskId = validateTaskId(id);
    const agentId = requireAgentOpt(opts);
    startTask(taskId, agentId);
    ok(getTask(taskId));
  });

task
  .command('block <id>')
  .description('Mark a task as blocked, with a reason')
  .requiredOption('--reason <reason>', 'why is it blocked')
  .option('--agent <id>', 'agent id')
  .action((id, opts) => {
    const taskId = validateTaskId(id);
    const agentId = requireAgentOpt(opts);
    const reason = validateString(opts.reason, '--reason', MAX_REASON_LEN);
    blockTask(taskId, agentId, reason);
    ok(getTask(taskId));
  });

task
  .command('done <id>')
  .description('Mark task as done')
  .option('--result <result>', 'short summary of result')
  .option('--agent <id>', 'agent id')
  .action((id, opts) => {
    const taskId = validateTaskId(id);
    const agentId = requireAgentOpt(opts);
    const result = opts.result
      ? validateString(opts.result, '--result', MAX_CONTENT_LEN)
      : undefined;
    completeTask(taskId, agentId, result);
    ok(getTask(taskId));
  });

task
  .command('fail <id>')
  .description('Mark task as failed')
  .requiredOption('--reason <reason>', 'failure reason')
  .option('--agent <id>', 'agent id')
  .action((id, opts) => {
    const taskId = validateTaskId(id);
    const agentId = requireAgentOpt(opts);
    const reason = validateString(opts.reason, '--reason', MAX_REASON_LEN);
    failTask(taskId, agentId, reason);
    ok(getTask(taskId));
  });

task
  .command('release <id>')
  .description('Release the task back to the pending pool')
  .option('--agent <id>', 'agent id')
  .action((id, opts) => {
    const taskId = validateTaskId(id);
    const agentId = requireAgentOpt(opts);
    releaseTask(taskId, agentId);
    ok(getTask(taskId));
  });

task
  .command('cancel <id>')
  .description('Cancel a task (orchestrator action)')
  .action((id) => {
    const taskId = validateTaskId(id);
    cancelTask(taskId);
    ok(getTask(taskId));
  });

// ---------- locks ----------

const lock = program.command('lock').description('File-level locks for safe concurrent editing');

lock
  .command('acquire <path>')
  .description('Acquire an exclusive lock on a file path')
  .option('--agent <id>', 'agent id')
  .option('--task <id>', 'associated task id')
  .option('--ttl <ms>', 'lock TTL in ms', '300000')
  .option('--reason <reason>', 'why you need the lock')
  .action((path, opts) => {
    const agentId = requireAgentOpt(opts);
    const taskId = opts.task ? validateTaskId(opts.task, '--task') : null;
    const ttl = validatePositiveInt(opts.ttl, '--ttl', MAX_TTL_MS);
    const reason = opts.reason
      ? validateString(opts.reason, '--reason', MAX_REASON_LEN)
      : undefined;
    try {
      const l = acquireLock({
        path,
        agent_id: agentId,
        task_id: taskId,
        ttl_ms: ttl,
        reason,
      });
      ok(l);
    } catch (e) {
      if (e instanceof LockError) {
        err(e.message, 4);
      }
      throw e;
    }
  });

lock
  .command('release <path>')
  .description('Release a lock you hold')
  .option('--agent <id>', 'agent id')
  .action((path, opts) => {
    const agentId = requireAgentOpt(opts);
    try {
      const released = releaseLock(path, agentId);
      ok({ released });
    } catch (e) {
      if (e instanceof LockError) err(e.message, 4);
      throw e;
    }
  });

lock
  .command('release-all')
  .description('Release all locks held by this agent')
  .option('--agent <id>', 'agent id')
  .action((opts) => {
    const agentId = requireAgentOpt(opts);
    const n = releaseAllLocksForAgent(agentId);
    ok({ released: n });
  });

lock
  .command('list')
  .description('List all active locks')
  .action(() => ok(listLocks()));

lock
  .command('check <path>')
  .description('Check if a path is locked')
  .action((path) => {
    try {
      const l = findLock(path);
      ok(l ?? { locked: false });
    } catch (e) {
      if (e instanceof LockError) err(e.message, 4);
      throw e;
    }
  });

// ---------- knowledge ----------

const know = program.command('knowledge').description('Shared knowledge base across agents');

know
  .command('add')
  .description('Record a finding, decision, warning, snippet, or reference')
  .requiredOption('--kind <kind>', 'finding|decision|warning|snippet|reference')
  .requiredOption('--title <title>', 'short title')
  .requiredOption('--content <content>', 'the content (markdown)')
  .option('--task <id>', 'associated task id')
  .option('--tags <tags>', 'comma-separated tags', '')
  .option('--agent <id>', 'agent id')
  .action((opts) => {
    const agentId = requireAgentOpt(opts);
    const kind = validateEnum(opts.kind, KNOWLEDGE_KINDS, '--kind');
    const title = validateString(opts.title, '--title', MAX_TITLE_LEN);
    const content = validateString(opts.content, '--content', MAX_CONTENT_LEN);
    const taskId = opts.task ? validateTaskId(opts.task, '--task') : null;
    const k = addKnowledge({
      agent_id: agentId,
      task_id: taskId,
      kind,
      title,
      content,
      tags: parseTagsCsv(opts.tags ?? ''),
    });
    ok(k);
  });

know
  .command('list')
  .description('List recent knowledge entries')
  .option('--limit <n>', 'max entries', '50')
  .action((opts) =>
    ok(listKnowledge(validatePositiveInt(opts.limit, '--limit', 10_000))),
  );

know
  .command('search <query>')
  .description('Full-text search the knowledge base')
  .option('--limit <n>', 'max results', '20')
  .action((query, opts) => {
    const q = validateString(query, 'query', MAX_CONTENT_LEN);
    const limit = validatePositiveInt(opts.limit, '--limit', 10_000);
    ok(searchKnowledge(q, limit));
  });

// ---------- messages ----------

const msg = program.command('msg').description('Inter-agent messages');

msg
  .command('send')
  .description('Send a message to another agent (or broadcast)')
  .requiredOption('--content <content>', 'message body')
  .option('--to <agent_id>', 'recipient agent id (omit to broadcast)')
  .option('--task <id>', 'associated task id')
  .option('--agent <id>', 'sender agent id')
  .action((opts) => {
    const from = requireAgentOpt(opts);
    const to = opts.to ? validateAgentId(opts.to, '--to') : null;
    const taskId = opts.task ? validateTaskId(opts.task, '--task') : null;
    const content = validateString(opts.content, '--content', MAX_CONTENT_LEN);
    const m = sendMessage({
      from_agent: from,
      to_agent: to,
      task_id: taskId,
      content,
    });
    ok(m);
  });

msg
  .command('inbox')
  .description('Read unread (or all) messages for this agent')
  .option('--agent <id>', 'agent id')
  .option('--all', 'include already-read messages')
  .action((opts) => {
    const id = requireAgentOpt(opts);
    const inbox = inboxFor(id, !opts.all);
    ok(inbox);
  });

msg
  .command('read <id>')
  .description('Mark a message as read')
  .action((id) => {
    if (!MESSAGE_ID_RE.test(id)) err(`message id must match ${MESSAGE_ID_RE}`);
    markRead(id);
    ok({ ok: true });
  });

// ---------- progress / activity ----------

program
  .command('progress <message...>')
  .description('Publish a free-form progress update visible to other agents and the TUI')
  .option('--agent <id>', 'agent id')
  .option('--task <id>', 'associated task id')
  .action((messageParts, opts) => {
    const agentId = requireAgentOpt(opts);
    const taskId = opts.task ? validateTaskId(opts.task, '--task') : null;
    const message = validateString(messageParts.join(' '), 'progress message', MAX_CONTENT_LEN);
    logActivity(agentId, taskId, 'progress', message);
    ok({ ok: true });
  });

program
  .command('activity')
  .description('Show recent activity across all agents')
  .option('--limit <n>', 'max entries', '50')
  .action((opts) =>
    ok(recentActivity(validatePositiveInt(opts.limit, '--limit', 10_000))),
  );

const diff = program.command('diff').description('Recorded file changes (captured on lock release)');

diff
  .command('list')
  .description('List recent file changes across all agents')
  .option('--limit <n>', 'max entries', '50')
  .action((opts) =>
    ok(listFileChanges(validatePositiveInt(opts.limit, '--limit', 10_000))),
  );

diff
  .command('mine')
  .description('List file changes attributed to this agent')
  .option('--agent <id>', 'agent id')
  .option('--limit <n>', 'max entries', '50')
  .action((opts) => {
    const id = requireAgentOpt(opts);
    const limit = validatePositiveInt(opts.limit, '--limit', 10_000);
    ok(changesForAgent(id, limit));
  });

diff
  .command('for-task <task_id>')
  .description('List file changes for a specific task')
  .action((id) => ok(changesForTask(validateTaskId(id))));

program
  .command('status')
  .description('Print a compact status snapshot (agents + their current tasks)')
  .action(() => {
    const agents = listAgents();
    const tasks = listTasks();
    ok({
      agents,
      tasks: {
        pending: tasks.filter((t) => t.status === 'pending'),
        claimed: tasks.filter((t) => t.status === 'claimed'),
        in_progress: tasks.filter((t) => t.status === 'in_progress'),
        blocked: tasks.filter((t) => t.status === 'blocked'),
        done: tasks.filter((t) => t.status === 'done'),
        failed: tasks.filter((t) => t.status === 'failed'),
      },
    });
  });

program.parseAsync(process.argv).catch((e) => {
  err((e as Error).message ?? String(e));
});
