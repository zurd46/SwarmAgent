import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { swarmagentDir } from '../shared/paths.js';
import { createTask, claimTask, getTask, listTasks } from './tasks.js';
import { listAgents, logActivity, setCurrentTask, setStatus } from './registry.js';
import { sendKeys } from './tmux.js';
import { spawnAgent, waitForAgentReady } from '../tui/spawn.js';
import type { Agent, Task } from '../shared/types.js';
import { getConfig } from '../shared/config.js';

export interface PlannedTask {
  title: string;
  description: string;
  tags: string[];
  dependencies: number[]; // indices of earlier tasks in the same plan
}

export interface TaskPlan {
  summary: string;
  tasks: PlannedTask[];
  raw_response?: string;
}

const DECOMPOSER_SYSTEM = `You are the planner for SwarmAgent, a multi-agent coding system. You decompose a single user request into a parallelizable list of subtasks that will be executed by separate Claude Code instances working on the same codebase.

Hard rules:
- Output ONLY valid JSON, no markdown fences, no prose, no preamble.
- Schema: {"summary": string, "tasks": [{"title": string, "description": string, "tags": [string], "dependencies": [number]}]}
- "dependencies" are indices (0-based) of earlier tasks in the same array that must finish first.

Splitting rules — be PERFECT here:
- Aim for 2–6 tasks. If the request is trivial, return a single task. Never over-decompose.
- Each task must own a DISTINCT slice of work (different files, modules, layers, or concerns). Two tasks that would touch the same files MUST be sequential, not parallel.
- The first tag of each task must be DISTINCT across the plan (it's used to name the spawned agent — duplicates create confusing names). Use specific tags like "auth-be", "auth-fe", "db", "tests-int", "docs" — NOT generic ones like "audit", "refactor" repeated for every task.
- Titles are imperative, specific, and under 60 chars. Avoid templates like "Audit X" repeated; instead name the concrete area: "Audit storage layer", "Audit messaging".
- Descriptions are 2–4 concrete sentences that name files, functions, or modules where possible. State the goal, the scope (which files), and the expected output (PR, finding, fix, test).
- If tasks naturally need to be sequential, set "dependencies" to the relevant earlier indices. Otherwise leave it empty so they run fully in parallel.
- Prefer breadth over depth: cover the full request in one plan rather than emitting one task and queuing more for later.`;

function findClaudeBin(): string | null {
  const r = spawnSync('which', ['claude'], { encoding: 'utf8' });
  if (r.status === 0) return r.stdout.trim();
  return null;
}

export interface DecomposeOptions {
  /** Called when the underlying claude process is started. */
  onStart?: (pid: number) => void;
  /** Called for each chunk of stdout received from claude — useful for spinners or live previews. */
  onProgress?: (chunk: string) => void;
  /** AbortSignal that, when fired, kills the underlying claude process. */
  signal?: AbortSignal;
  /** Override the planner model (defaults to the user's claude default). */
  model?: string;
}

/**
 * Calls the local \`claude\` CLI in non-interactive mode to decompose the prompt
 * into a structured task plan. Fully async — the event loop stays free while
 * claude is generating, so the TUI keeps rendering and the user can cancel.
 */
export function decomposePrompt(userPrompt: string, opts: DecomposeOptions = {}): Promise<TaskPlan> {
  const claudeBin = findClaudeBin();
  if (!claudeBin) {
    return Promise.reject(
      new Error(
        'claude CLI not found on PATH. Install it (npm install -g @anthropic-ai/claude-code).',
      ),
    );
  }

  const cfg = getConfig();
  const planSize = cfg.default_plan_size;
  const fullPrompt = `${DECOMPOSER_SYSTEM}\n\nIMPORTANT — operator constraint: aim for AT MOST ${planSize} tasks in the plan. ` +
    `Only one user with a shared Claude Code quota is running multiple agents in parallel. ` +
    `Over-decomposing burns through their rate limits without speed-up. If the request is small, return 1–2 tasks.\n\n` +
    `USER REQUEST:\n${userPrompt}\n\nReturn JSON now.`;
  const args = ['-p', fullPrompt, '--output-format', 'text', '--dangerously-skip-permissions'];
  if (opts.model) {
    args.push('--model', opts.model);
  }

  return new Promise<TaskPlan>((resolve, reject) => {
    const child = spawn(claudeBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    opts.onStart?.(child.pid ?? 0);

    let stdout = '';
    let stderr = '';
    let killedByAbort = false;

    const timeout = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('planner timed out after 180s'));
    }, 180_000);

    const onAbort = () => {
      killedByAbort = true;
      child.kill('SIGTERM');
    };
    opts.signal?.addEventListener('abort', onAbort);

    child.stdout.on('data', (b: Buffer) => {
      const s = b.toString('utf8');
      stdout += s;
      opts.onProgress?.(s);
    });
    child.stderr.on('data', (b: Buffer) => {
      stderr += b.toString('utf8');
    });

    child.on('error', (e) => {
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(new Error(`failed to launch claude: ${e.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      opts.signal?.removeEventListener('abort', onAbort);
      if (killedByAbort) {
        reject(new Error('cancelled'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`claude -p failed (exit ${code}): ${stderr || stdout.slice(0, 300) || 'no output'}`));
        return;
      }
      const raw = stdout.trim();
      const json = extractJson(raw);
      if (!json) {
        reject(new Error(`could not extract JSON from planner output:\n${raw.slice(0, 500)}`));
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (e) {
        reject(new Error(`planner output was not valid JSON: ${(e as Error).message}\n${json.slice(0, 500)}`));
        return;
      }
      try {
        const plan = validatePlan(parsed);
        plan.raw_response = raw;
        resolve(plan);
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

function extractJson(s: string): string | null {
  // Try direct parse first (fast path).
  const trimmed = s.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;
  // Strip code fences.
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  // Find first balanced { ... }.
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

function validatePlan(x: unknown): TaskPlan {
  if (typeof x !== 'object' || x === null) throw new Error('plan is not an object');
  const o = x as Record<string, unknown>;
  if (typeof o.summary !== 'string') throw new Error('plan.summary must be a string');
  if (!Array.isArray(o.tasks)) throw new Error('plan.tasks must be an array');
  if (o.tasks.length === 0) throw new Error('plan.tasks is empty');
  const tasks: PlannedTask[] = o.tasks.map((t, i) => {
    if (typeof t !== 'object' || t === null) throw new Error(`task[${i}] is not an object`);
    const tt = t as Record<string, unknown>;
    const title = String(tt.title ?? '').trim();
    const description = String(tt.description ?? '').trim();
    if (!title) throw new Error(`task[${i}].title is required`);
    const tags = Array.isArray(tt.tags) ? tt.tags.map(String) : [];
    const deps = Array.isArray(tt.dependencies)
      ? tt.dependencies.map((d) => Number(d)).filter((d) => Number.isInteger(d) && d >= 0 && d < i)
      : [];
    return { title, description, tags, dependencies: deps };
  });
  return { summary: String(o.summary), tasks };
}

// ---------- dispatch ----------

export interface DispatchOptions {
  maxNewAgents?: number;
  agentNamePrefix?: string;
  /** if true, agents that match a task's tags are preferred */
  matchTags?: boolean;
}

export interface DispatchedTask {
  task: Task;
  agent: Agent | null; // null if queued (dependencies not yet met, or no agent available)
  status: 'dispatched' | 'queued' | 'failed';
  note?: string;
}

export interface DispatchResult {
  created_task_ids: string[];
  dispatched: DispatchedTask[];
}

/**
 * Create the plan's tasks in the DB, then assign each independent task to an
 * idle agent (spawning new ones up to maxNewAgents if necessary), and inject a
 * dispatch message into each agent's tmux session.
 *
 * Tasks with unmet dependencies are left pending; agents will pull them via
 * `coord task next` once their parents complete (or you can re-run dispatch).
 */
// Module-level mutex preventing the auto-dispatch sweeper from racing an
// explicit dispatchPlan call. Tasks created inside dispatchPlan would
// otherwise be claimed by the sweeper between createTask and claimTask.
let dispatchLockActive = false;

export function isDispatchLocked(): boolean {
  return dispatchLockActive;
}

export async function dispatchPlan(plan: TaskPlan, opts: DispatchOptions = {}): Promise<DispatchResult> {
  dispatchLockActive = true;
  try {
    return await dispatchPlanInner(plan, opts);
  } finally {
    dispatchLockActive = false;
  }
}

async function dispatchPlanInner(plan: TaskPlan, opts: DispatchOptions): Promise<DispatchResult> {
  const cfg = getConfig();
  const maxNew = opts.maxNewAgents ?? cfg.default_max_new_agents;
  const namePrefix = opts.agentNamePrefix ?? 'agent';
  const maxConcurrent = cfg.max_concurrent_agents;
  const stagger = cfg.stagger_spawn_ms;

  // 1. Create all tasks first so deps can refer to real ids.
  const created: Task[] = [];
  for (let i = 0; i < plan.tasks.length; i++) {
    const p = plan.tasks[i];
    const parentId = p.dependencies.length > 0 ? created[p.dependencies[0]].id : null;
    const t = createTask({
      title: p.title,
      description: p.description,
      tags: p.tags,
      parent_task_id: parentId,
    });
    created.push(t);
  }

  // Track dispatch results.
  const dispatched: DispatchedTask[] = [];

  // 2. For tasks with no dependencies, assign to an agent now. Tasks with
  //    dependencies are left pending — they'll be picked up by
  //    dispatchReadyPending() once their parents complete.
  let spawnedThisRun = 0;

  for (let i = 0; i < created.length; i++) {
    const planned = plan.tasks[i];
    const task = created[i];

    if (planned.dependencies.length > 0) {
      dispatched.push({ task, agent: null, status: 'queued', note: 'waiting on dependency' });
      continue;
    }

    // Honor the global concurrency cap — count agents that are currently
    // working (busy) plus those we've already claimed for in this run.
    const busyNow = listAgents().filter((a) => a.status === 'busy').length;
    if (busyNow >= maxConcurrent) {
      dispatched.push({
        task,
        agent: null,
        status: 'queued',
        note: `concurrency cap reached (${busyNow}/${maxConcurrent}) — will auto-dispatch when an agent frees up`,
      });
      continue;
    }

    // Find an available agent: idle, not stale, no current_task.
    let agent = pickAgent(planned.tags, opts.matchTags ?? true);

    if (!agent && spawnedThisRun < maxNew && busyNow < maxConcurrent) {
      try {
        // Stagger spawns to avoid burst-loading Claude's auth/rate limits.
        if (spawnedThisRun > 0 && stagger > 0) await sleep(stagger);
        const name = uniqueAgentName(namePrefix, planned.tags);
        const res = spawnAgent({ name });
        spawnedThisRun++;
        // Wait for Claude to finish launching and auto-confirm the
        // "trust this folder?" dialog before we attempt to dispatch.
        await waitForAgentReady(res.session, { timeoutMs: 20_000 });
        agent = listAgents().find((a) => a.id === res.agent_id) ?? null;
      } catch (e) {
        dispatched.push({
          task,
          agent: null,
          status: 'failed',
          note: `spawn failed: ${(e as Error).message}`,
        });
        continue;
      }
    }

    if (!agent) {
      dispatched.push({ task, agent: null, status: 'queued', note: 'no idle agent available' });
      continue;
    }

    const claimed = claimTask(task.id, agent.id);
    if (!claimed) {
      dispatched.push({
        task,
        agent: null,
        status: 'failed',
        note: 'claim race lost — another agent took it',
      });
      continue;
    }
    setCurrentTask(agent.id, task.id);
    setStatus(agent.id, 'busy');

    if (agent.tmux_session) {
      sendDispatchKeys(agent.tmux_session, task);
    }
    logActivity(
      agent.id,
      task.id,
      'dispatch',
      `Orchestrator dispatched: ${task.title}`,
    );
    dispatched.push({ task: claimed, agent, status: 'dispatched' });
  }

  return {
    created_task_ids: created.map((t) => t.id),
    dispatched,
  };
}

function suffixFromTags(tags: string[]): string {
  const t = tags.find((x) => x && x.length <= 12);
  if (!t) return '';
  return t.replace(/[^a-z0-9]/gi, '').toLowerCase();
}

/**
 * Build an agent name guaranteed unique against currently-registered agents.
 * If a tag is available, use "<prefix>-<tag>", appending -2, -3, ... on collision.
 */
function uniqueAgentName(prefix: string, tags: string[]): string {
  const existing = new Set(listAgents().map((a) => a.name));
  const tagSuffix = suffixFromTags(tags);
  const base = tagSuffix ? `${prefix}-${tagSuffix}` : prefix;
  if (!existing.has(base)) return base;
  for (let i = 2; i < 999; i++) {
    const candidate = `${base}-${i}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

function pickAgent(tags: string[], matchTags: boolean): Agent | null {
  const candidates = listAgents().filter(
    (a) => a.status === 'idle' && !a.current_task_id && a.tmux_session,
  );
  if (candidates.length === 0) return null;
  if (!matchTags || tags.length === 0) return candidates[0];

  // Prefer an agent whose name includes any of the tags (heuristic — agents
  // spawned by tag will have the tag baked into their name).
  const tagged = candidates.find((a) =>
    tags.some((t) => a.name.toLowerCase().includes(t.toLowerCase())),
  );
  return tagged ?? candidates[0];
}

function sendDispatchKeys(session: string, task: Task): void {
  // Two-step dispatch:
  //   1. Write the full briefing to .swarmagent/dispatches/<task_id>.md
  //   2. Type a SHORT instruction into Claude's input asking it to read that
  //      file and execute. This avoids tmux send-keys quoting issues with
  //      long messages that contain backticks, brackets and quotes.
  const briefingPath = writeDispatchBriefing(task);
  const title = task.title.replace(/\s+/g, ' ').trim();
  const short =
    `[SwarmAgent dispatch] You have been claimed for task ${task.id} ("${title}"). ` +
    `Read ${briefingPath} now, then follow the instructions inside it exactly.`;
  sendKeys(session, short);
}

function writeDispatchBriefing(task: Task): string {
  const dir = join(swarmagentDir(), 'dispatches');
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // best-effort
  }
  const path = join(dir, `${task.id}.md`);
  const body = `# SwarmAgent dispatch · ${task.id}

**Title:** ${task.title}

${task.description ? `**Description:**\n\n${task.description}\n` : ''}
${task.tags ? `**Tags:** ${task.tags}\n` : ''}

## Do this, in order

1. \`coord task show ${task.id}\`
   – pull the canonical task record from the coordinator (id, status, claimed_by must be you).
2. \`coord task start ${task.id}\`
   – flip status to in_progress so the orchestrator and the human see you're actually working.
3. \`coord knowledge search "<keywords from the task>"\`
   – check if another agent already documented something relevant; reuse it.
4. **Before editing any file**, run \`coord lock acquire <path> --task ${task.id} --reason "..."\`. If it fails with a lock conflict, do NOT edit that file; either pick a different sub-area or \`coord task block ${task.id} --reason "..."\` and stop.
5. Do the work. Publish progress as you go: \`coord progress "what I'm doing now"\`.
6. \`coord lock release <path>\` when you're done with a file. SwarmAgent captures the diff at this moment, so always release.
7. Share any non-obvious learning: \`coord knowledge add --kind finding --title "..." --content "..." --task ${task.id}\`.
8. Finish: \`coord task done ${task.id} --result "1-2 sentences on what shipped"\`. This releases your locks and frees your agent.
9. If more pending tasks are waiting, run \`coord task next\` to pull one. Otherwise wait for the next dispatch.

## If you cannot do this task

- Wrong scope / not your skill / blocked by another agent → \`coord task release ${task.id}\` and explain via \`coord progress "released because ..."\`.
- Hard blocker → \`coord task fail ${task.id} --reason "..."\`.

## Hard rules (from CLAUDE.md)

- Never edit a file you don't hold a lock on.
- Never claim more than one task at a time.
- Heartbeats run automatically; don't worry about them.
- Inbox: \`coord msg inbox\` — other agents may have left you messages.

Now start with step 1.
`;
  writeFileSync(path, body);
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort
  }
  return path;
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

/**
 * Auto-recovery: any task that has been in 'claimed' (not yet in_progress)
 * for at least `staleMs` gets its dispatch keystrokes re-sent. This handles
 * the case where the initial dispatch arrived before Claude was ready and
 * the keys were eaten by a startup prompt. Tracks last-redispatch time per
 * task so we don't spam every sweep tick.
 */
const lastRedispatchAt = new Map<string, number>();

export function redispatchStaleClaimed(staleMs = 30_000): number {
  const ts = Date.now();
  const tasks = listTasks({ status: 'claimed' });
  const agents = listAgents();
  const byId = new Map(agents.map((a) => [a.id, a]));
  let count = 0;
  for (const t of tasks) {
    if (!t.claimed_by) continue;
    if (ts - t.updated_at < staleMs) continue;
    const lastTry = lastRedispatchAt.get(t.id) ?? 0;
    if (ts - lastTry < staleMs) continue;
    const a = byId.get(t.claimed_by);
    if (!a?.tmux_session) continue;
    sendDispatchKeys(a.tmux_session, t);
    logActivity(a.id, t.id, 'dispatch', `Auto-redispatched (stale claimed): ${t.title}`);
    lastRedispatchAt.set(t.id, ts);
    count++;
  }
  return count;
}

/**
 * Re-send the dispatch briefing to every agent that is `busy` with a claimed
 * task. Useful when the original tmux send-keys was eaten by a prompt or the
 * agent is sitting idle in front of a fresh input box. Idempotent.
 */
export function redispatchAllBusy(): { redispatched: number; agents: string[] } {
  const agents = listAgents();
  const tasks = listTasks();
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  const names: string[] = [];
  for (const a of agents) {
    if (a.status !== 'busy' || !a.tmux_session || !a.current_task_id) continue;
    const t = tasksById.get(a.current_task_id);
    if (!t || (t.status !== 'claimed' && t.status !== 'in_progress')) continue;
    sendDispatchKeys(a.tmux_session, t);
    logActivity(a.id, t.id, 'dispatch', `Re-dispatched (manual): ${t.title}`);
    names.push(a.name);
  }
  return { redispatched: names.length, agents: names };
}

/**
 * Re-dispatch any pending tasks whose parents are now complete and there are
 * idle agents available. Safe to call frequently — only acts on truly ready
 * tasks. Returns the list of newly-dispatched tasks.
 */
export function dispatchReadyPending(opts: { matchTags?: boolean } = {}): DispatchedTask[] {
  // Honor the dispatch lock so an in-flight dispatchPlan() can finish without
  // the sweeper stealing its tasks during the create→claim window.
  if (dispatchLockActive) return [];
  const cfg = getConfig();
  const pending = listTasks({ status: 'pending' });
  const results: DispatchedTask[] = [];
  for (const t of pending) {
    if (t.parent_task_id) {
      // Direct lookup by primary key — used to listTasks() (full scan) +
      // .filter(), an O(N) per-pending-task query that turned into an N+1.
      const parent = getTask(t.parent_task_id);
      if (!parent || parent.status !== 'done') continue;
    }
    // Respect the concurrency cap.
    const busyNow = listAgents().filter((a) => a.status === 'busy').length;
    if (busyNow >= cfg.max_concurrent_agents) {
      results.push({ task: t, agent: null, status: 'queued', note: 'concurrency cap reached' });
      continue;
    }
    const agent = pickAgent(t.tags ? t.tags.split(',').filter(Boolean) : [], opts.matchTags ?? true);
    if (!agent) {
      results.push({ task: t, agent: null, status: 'queued', note: 'no idle agent' });
      continue;
    }
    const claimed = claimTask(t.id, agent.id);
    if (!claimed) {
      results.push({ task: t, agent: null, status: 'failed', note: 'claim race lost' });
      continue;
    }
    if (agent.tmux_session) sendDispatchKeys(agent.tmux_session, t);
    logActivity(agent.id, t.id, 'dispatch', `Re-dispatched: ${t.title}`);
    results.push({ task: claimed, agent, status: 'dispatched' });
  }
  return results;
}
