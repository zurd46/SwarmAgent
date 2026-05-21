import React, { useState, useMemo } from 'react';
import { Box, useApp, useInput, Text } from 'ink';
import { Header } from './components/Header.js';
import { AgentList } from './components/AgentList.js';
import { TaskBoard, flatTasks } from './components/TaskBoard.js';
import { ActivityFeed } from './components/ActivityFeed.js';
import { KnowledgeView } from './components/KnowledgeView.js';
import { StreamView } from './components/StreamView.js';
import { DiffsView } from './components/DiffsView.js';
import { DiffPanel } from './components/DiffPanel.js';
import { listFileChanges, changesForTask } from '../core/diffs.js';
import { Footer } from './components/Footer.js';
import { Modal } from './components/Modal.js';
import { ComposeView } from './components/ComposeView.js';
import { useLiveQuery } from './hooks/useLiveQuery.js';
import { listAgents, recentActivity } from '../core/registry.js';
import { listTasks, createTask, cancelTask, deleteTask, releaseTask } from '../core/tasks.js';
import { listKnowledge } from '../core/knowledge.js';
import { spawnAgent, killAgent, attachAgent, unstickAllAgents, waitForAgentReady } from './spawn.js';
import { redispatchAllBusy } from '../core/orchestrator.js';
import { tmuxAvailable } from '../core/tmux.js';
import type { Agent, Task } from '../shared/types.js';

type View = 'dashboard' | 'tasks' | 'agents' | 'activity' | 'knowledge' | 'stream' | 'diffs';
type Focus = 'agents' | 'tasks';
type ModalKind = null | 'new-task' | 'spawn-agent' | 'attach-info' | 'compose';

export const App: React.FC = () => {
  const { exit } = useApp();
  const [view, setView] = useState<View>('dashboard');
  const [focus, setFocus] = useState<Focus>('tasks');
  const [agentSel, setAgentSel] = useState(0);
  const [taskSel, setTaskSel] = useState(0);
  const [modal, setModal] = useState<ModalKind>(null);
  const [toast, setToast] = useState<{ msg: string; err: boolean } | null>(null);
  const [attachMsg, setAttachMsg] = useState<string>('');

  const agents = useLiveQuery<Agent[]>(() => listAgents(), 750);
  const tasks = useLiveQuery<Task[]>(() => listTasks(), 750);
  const activity = useLiveQuery(() => recentActivity(60), 1000);
  const knowledge = useLiveQuery(() => listKnowledge(60), 1500);
  const fileChanges = useLiveQuery(() => listFileChanges(60), 1500);
  const tmuxOk = useMemo(() => tmuxAvailable(), []);

  const flat = useMemo(() => flatTasks(tasks), [tasks]);
  const selectedTask = flat[taskSel] ?? null;
  const selectedTaskChanges = useLiveQuery(
    () => (selectedTask ? changesForTask(selectedTask.id) : []),
    1500,
  );
  const counts = useMemo(() => {
    const pending = tasks.filter((t) => t.status === 'pending').length;
    const active = tasks.filter((t) => t.status === 'claimed' || t.status === 'in_progress').length;
    return { pending, active };
  }, [tasks]);

  const flash = (msg: string, err = false) => {
    setToast({ msg, err });
    setTimeout(() => setToast(null), 4000);
  };

  useInput((input, key) => {
    if (modal) return; // input handled by modal
    if (input === 'q' || (key.ctrl && input === 'c')) {
      exit();
      return;
    }
    if (key.tab) {
      setFocus((f) => (f === 'agents' ? 'tasks' : 'agents'));
      return;
    }
    if (input === '1') setView('dashboard');
    if (input === '2') setView('tasks');
    if (input === '3') setView('agents');
    if (input === '4') setView('activity');
    if (input === '5') setView('knowledge');
    if (input === '6') setView('stream');
    if (input === '7') setView('diffs');

    if (input === 'n') {
      setModal('new-task');
      return;
    }
    if (input === 's') {
      if (!tmuxOk) {
        flash('tmux is not installed — run "brew install tmux"', true);
        return;
      }
      setModal('spawn-agent');
      return;
    }

    if (input === 'p') {
      setModal('compose');
      return;
    }

    if (input === 'u') {
      const r = unstickAllAgents();
      const rd = redispatchAllBusy();
      const parts: string[] = [];
      if (r.confirmed > 0) parts.push(`confirmed "trust" on ${r.confirmed}/${r.checked}`);
      if (rd.redispatched > 0) parts.push(`re-dispatched ${rd.redispatched} agents`);
      flash(parts.length ? parts.join(' · ') : `no stuck agents (checked ${r.checked})`);
      return;
    }

    if (key.upArrow) {
      if (focus === 'agents') setAgentSel((i) => Math.max(0, i - 1));
      else setTaskSel((i) => Math.max(0, i - 1));
      return;
    }
    if (key.downArrow) {
      if (focus === 'agents') {
        setAgentSel((i) => Math.min(agents.length - 1, i + 1));
      } else {
        setTaskSel((i) => Math.min(flat.length - 1, i + 1));
      }
      return;
    }

    if (input === 'a' && focus === 'agents') {
      const a = agents[agentSel];
      if (!a) return;
      const r = attachAgent(a.id);
      if (r.ok) {
        setAttachMsg(r.message);
        setModal('attach-info');
      } else {
        flash(r.message, true);
      }
      return;
    }

    if (input === 'k' && focus === 'agents') {
      const a = agents[agentSel];
      if (!a) return;
      const r = killAgent(a.id);
      flash(r.message, !r.ok);
      return;
    }

    if (input === 'r' && focus === 'tasks') {
      const t = flat[taskSel];
      if (!t || !t.claimed_by) return;
      releaseTask(t.id, t.claimed_by);
      flash(`Released ${t.id} back to pool`);
      return;
    }

    if (input === 'c' && focus === 'tasks') {
      const t = flat[taskSel];
      if (!t) return;
      cancelTask(t.id);
      flash(`Cancelled ${t.id}`);
      return;
    }

    if (input === 'd' && focus === 'tasks') {
      const t = flat[taskSel];
      if (!t) return;
      if (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') {
        deleteTask(t.id);
        flash(`Deleted ${t.id}`);
      } else {
        flash('Only done/failed/cancelled tasks can be deleted', true);
      }
      return;
    }
  });

  const renderMain = () => {
    if (view === 'dashboard') {
      return (
        <Box flexDirection="row" flexGrow={1}>
          <AgentList agents={agents} tasks={tasks} selectedIndex={agentSel} focused={focus === 'agents'} />
          <TaskBoard tasks={tasks} agents={agents} selectedIndex={taskSel} focused={focus === 'tasks'} />
        </Box>
      );
    }
    if (view === 'tasks') {
      return (
        <Box flexDirection="row" flexGrow={1}>
          <TaskBoard tasks={tasks} agents={agents} selectedIndex={taskSel} focused />
          <DiffPanel
            taskId={selectedTask?.id ?? null}
            taskTitle={selectedTask?.title}
            changes={selectedTaskChanges}
            maxLines={40}
          />
        </Box>
      );
    }
    if (view === 'agents') {
      return (
        <AgentList agents={agents} tasks={tasks} selectedIndex={agentSel} focused />
      );
    }
    if (view === 'activity') {
      return <ActivityFeed activity={activity} agents={agents} />;
    }
    if (view === 'stream') {
      return <StreamView agents={agents} tasks={tasks} />;
    }
    if (view === 'diffs') {
      return <DiffsView changes={fileChanges} agents={agents} />;
    }
    return <KnowledgeView entries={knowledge} agents={agents} />;
  };

  return (
    <Box flexDirection="column" height="100%">
      <Header
        view={view}
        agentCount={agents.filter((a) => a.status !== 'stopped').length}
        taskPending={counts.pending}
        taskActive={counts.active}
        tmuxOk={tmuxOk}
      />

      {renderMain()}

      {view === 'dashboard' && (
        <DiffPanel
          taskId={selectedTask?.id ?? null}
          taskTitle={selectedTask?.title}
          changes={selectedTaskChanges}
          maxLines={10}
        />
      )}

      {view === 'dashboard' && (
        <ActivityFeed activity={activity.slice(0, 6)} agents={agents} />
      )}

      <Footer message={toast?.msg ?? null} isError={!!toast?.err} />

      {modal === 'new-task' && (
        <Modal
          title="New Task"
          fields={[
            { key: 'title', label: 'Title', required: true, placeholder: 'Short, imperative title' },
            { key: 'description', label: 'Description', placeholder: 'Optional details' },
            { key: 'tags', label: 'Tags (comma-separated)', placeholder: 'frontend,bug,p1' },
          ]}
          onSubmit={(v) => {
            const t = createTask({
              title: v.title.trim(),
              description: v.description?.trim() ?? '',
              tags: (v.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean),
            });
            setModal(null);
            flash(`Created task ${t.id}: ${t.title}`);
          }}
          onCancel={() => setModal(null)}
        />
      )}

      {modal === 'spawn-agent' && (
        <Modal
          title="Spawn Claude Code Agent"
          fields={[
            { key: 'name', label: 'Name', required: true, placeholder: 'e.g. backend-1' },
            { key: 'command', label: 'Launch command', placeholder: 'claude (default)' },
          ]}
          onSubmit={(v) => {
            try {
              const r = spawnAgent({
                name: v.name.trim(),
                command: v.command?.trim() || undefined,
              });
              setModal(null);
              setAttachMsg(`${r.message}\n\nTo attach:  tmux attach -t ${r.session}`);
              setModal('attach-info');
              // Auto-confirm the "trust this folder" prompt in the background
              // so a manually-spawned agent is also immediately usable.
              waitForAgentReady(r.session, { timeoutMs: 12_000 }).catch(() => {});
            } catch (e) {
              setModal(null);
              flash((e as Error).message, true);
            }
          }}
          onCancel={() => setModal(null)}
        />
      )}

      {modal === 'compose' && (
        <ComposeView
          onClose={() => setModal(null)}
          onFlash={(msg, err) => flash(msg, err)}
        />
      )}

      {modal === 'attach-info' && (
        <Box borderStyle="double" borderColor="green" flexDirection="column" paddingX={2} paddingY={1} marginTop={1}>
          <Text bold color="green">Agent ready</Text>
          {attachMsg.split('\n').map((line, i) => (
            <Text key={i}>{line}</Text>
          ))}
          <Box marginTop={1}>
            <Text dimColor>[Enter/Esc] close</Text>
          </Box>
          <CloseHandler onClose={() => setModal(null)} />
        </Box>
      )}
    </Box>
  );
};

const CloseHandler: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  useInput((_input, key) => {
    if (key.return || key.escape) onClose();
  });
  return null;
};
