export type AgentStatus = 'idle' | 'busy' | 'stale' | 'stopped';

export interface Agent {
  id: string;
  name: string;
  tmux_session: string | null;
  workspace: string;
  status: AgentStatus;
  current_task_id: string | null;
  started_at: number;
  last_heartbeat: number;
  pid: number | null;
  meta: string | null;
}

export type TaskStatus = 'pending' | 'claimed' | 'in_progress' | 'blocked' | 'done' | 'failed' | 'cancelled';

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  claimed_by: string | null;
  parent_task_id: string | null;
  tags: string;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  result: string | null;
}

export interface FileLock {
  path: string;
  agent_id: string;
  task_id: string | null;
  acquired_at: number;
  expires_at: number;
  reason: string | null;
}

export type KnowledgeKind = 'finding' | 'decision' | 'warning' | 'snippet' | 'reference';

export interface Knowledge {
  id: string;
  agent_id: string;
  task_id: string | null;
  kind: KnowledgeKind;
  title: string;
  content: string;
  tags: string;
  created_at: number;
}

export interface ActivityEntry {
  id: string;
  agent_id: string;
  task_id: string | null;
  kind: string;
  message: string;
  created_at: number;
}

export interface AgentMessage {
  id: string;
  from_agent: string;
  to_agent: string | null;
  task_id: string | null;
  content: string;
  read: number;
  created_at: number;
}
