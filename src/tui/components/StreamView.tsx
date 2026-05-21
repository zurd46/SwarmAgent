import React, { useEffect, useState } from 'react';
import { Box, Text } from 'ink';
import type { Agent, Task } from '../../shared/types.js';
import { capturePane } from '../../core/tmux.js';
import { fmtAge, statusColor, truncate } from '../util/format.js';

interface Props {
  agents: Agent[];
  tasks: Task[];
  paneLines?: number;
  refreshMs?: number;
}

// Strip ANSI escape sequences and stray control chars so Ink renders cleanly.
function clean(s: string): string {
  return s
    // CSI sequences
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    // OSC sequences
    .replace(/\x1B\][^\x07]*\x07/g, '')
    // Other escape sequences
    .replace(/\x1B[@-Z\\-_]/g, '')
    // Raw control chars except newline/tab
    .replace(/[\x00-\x08\x0B-\x1F\x7F]/g, '');
}

function lastNonEmptyLines(text: string, n: number): string[] {
  const all = text.split('\n').map((l) => l.replace(/\s+$/g, ''));
  // strip trailing empty lines (tmux pads to terminal height)
  let end = all.length;
  while (end > 0 && all[end - 1] === '') end--;
  return all.slice(Math.max(0, end - n), end);
}

export const StreamView: React.FC<Props> = ({ agents, tasks, paneLines = 8, refreshMs = 1000 }) => {
  const [panes, setPanes] = useState<Record<string, string[]>>({});
  const [lastTick, setLastTick] = useState<number>(Date.now());

  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      const next: Record<string, string[]> = {};
      for (const a of agents) {
        if (!a.tmux_session) continue;
        const raw = capturePane(a.tmux_session, paneLines + 6);
        next[a.id] = lastNonEmptyLines(clean(raw), paneLines);
      }
      setPanes(next);
      setLastTick(Date.now());
    };
    tick();
    const t = setInterval(tick, refreshMs);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [agents.map((a) => a.id).join(','), paneLines, refreshMs]);

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const liveAgents = agents.filter((a) => a.status !== 'stopped' && a.tmux_session);

  return (
    <Box
      borderStyle="round"
      borderColor="cyan"
      flexDirection="column"
      paddingX={1}
      flexGrow={1}
    >
      <Box justifyContent="space-between">
        <Text>
          <Text bold color="cyan">Live Stream</Text>
          <Text dimColor> · {liveAgents.length} agent{liveAgents.length === 1 ? '' : 's'} · refresh {refreshMs}ms · last tick {fmtAge(lastTick)}</Text>
        </Text>
      </Box>

      {liveAgents.length === 0 && (
        <Text dimColor>(no live tmux agents — spawn one with [s])</Text>
      )}

      {liveAgents.map((a, idx) => {
        const current = a.current_task_id ? taskById.get(a.current_task_id) : null;
        const lines = panes[a.id] ?? ['(reading pane…)'];
        return (
          <Box
            key={a.id}
            flexDirection="column"
            marginTop={idx === 0 ? 1 : 1}
            borderStyle="single"
            borderColor={a.status === 'busy' ? 'magenta' : a.status === 'stale' ? 'red' : 'gray'}
            paddingX={1}
          >
            <Text>
              <Text color={statusColor(a.status)}>●</Text>
              <Text bold> {a.name}</Text>
              <Text dimColor> {a.id}</Text>
              <Text dimColor> · hb {fmtAge(a.last_heartbeat)}</Text>
              {current ? (
                <Text>
                  <Text dimColor> · </Text>
                  <Text color="magenta">{truncate(current.title, 50)}</Text>
                </Text>
              ) : (
                <Text dimColor> · idle</Text>
              )}
            </Text>
            <Box flexDirection="column" marginTop={1}>
              {lines.length === 0 ? (
                <Text dimColor>(pane is empty)</Text>
              ) : (
                lines.map((l, i) => (
                  <Text key={i} dimColor={false}>
                    {truncate(l || ' ', 140)}
                  </Text>
                ))
              )}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
};
