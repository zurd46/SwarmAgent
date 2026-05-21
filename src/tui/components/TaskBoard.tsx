import React from 'react';
import { Box, Text } from 'ink';
import type { Agent, Task, TaskStatus } from '../../shared/types.js';
import { statusColor, truncate, fmtAge } from '../util/format.js';

interface Props {
  tasks: Task[];
  agents: Agent[];
  selectedIndex: number;
  focused: boolean;
}

const COLUMN_ORDER: TaskStatus[] = ['pending', 'claimed', 'in_progress', 'blocked', 'done', 'failed'];

export const TaskBoard: React.FC<Props> = ({ tasks, agents, selectedIndex, focused }) => {
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const flat = [...tasks].sort((a, b) => {
    const ai = COLUMN_ORDER.indexOf(a.status);
    const bi = COLUMN_ORDER.indexOf(b.status);
    if (ai !== bi) return ai - bi;
    return b.updated_at - a.updated_at;
  });

  const byStatus = new Map<TaskStatus, Task[]>();
  for (const t of flat) {
    const list = byStatus.get(t.status) ?? [];
    list.push(t);
    byStatus.set(t.status, list);
  }

  let runningIndex = 0;

  return (
    <Box
      borderStyle={focused ? 'double' : 'round'}
      borderColor={focused ? 'cyan' : 'gray'}
      flexDirection="column"
      paddingX={1}
      flexGrow={2}
    >
      <Text bold color="cyan">Task Board</Text>
      {flat.length === 0 && <Text dimColor>(no tasks — press [n] to create one)</Text>}
      {COLUMN_ORDER.map((status) => {
        const list = byStatus.get(status) ?? [];
        if (list.length === 0) return null;
        return (
          <Box key={status} flexDirection="column" marginTop={1}>
            <Text>
              <Text color={statusColor(status)} bold>{status.toUpperCase()}</Text>
              <Text dimColor> ({list.length})</Text>
            </Text>
            {list.map((t) => {
              const isSel = focused && runningIndex === selectedIndex;
              runningIndex++;
              const a = t.claimed_by ? agentById.get(t.claimed_by) : null;
              return (
                <Box key={t.id} marginLeft={1}>
                  <Text color={isSel ? 'black' : undefined} backgroundColor={isSel ? 'cyan' : undefined}>
                    {isSel ? '▶ ' : '  '}
                    <Text dimColor>{t.id}</Text> {truncate(t.title, 60)}
                    {a ? <Text color="yellow"> · {a.name}</Text> : null}
                    <Text dimColor> · {fmtAge(t.updated_at)}</Text>
                  </Text>
                </Box>
              );
            })}
          </Box>
        );
      })}
    </Box>
  );
};

export function flatTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    const ai = COLUMN_ORDER.indexOf(a.status);
    const bi = COLUMN_ORDER.indexOf(b.status);
    if (ai !== bi) return ai - bi;
    return b.updated_at - a.updated_at;
  });
}
