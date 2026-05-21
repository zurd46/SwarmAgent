import React from 'react';
import { Box, Text } from 'ink';
import type { Agent, Task } from '../../shared/types.js';
import { fmtAge, statusColor, truncate } from '../util/format.js';

interface Props {
  agents: Agent[];
  tasks: Task[];
  selectedIndex: number;
  focused: boolean;
}

export const AgentList: React.FC<Props> = ({ agents, tasks, selectedIndex, focused }) => {
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  return (
    <Box
      borderStyle={focused ? 'double' : 'round'}
      borderColor={focused ? 'cyan' : 'gray'}
      flexDirection="column"
      paddingX={1}
      flexGrow={1}
    >
      <Text bold color="cyan">Agents</Text>
      {agents.length === 0 && <Text dimColor>(no agents — press [s] to spawn one)</Text>}
      {agents.map((a, i) => {
        const isSel = focused && i === selectedIndex;
        const current = a.current_task_id ? taskById.get(a.current_task_id) : null;
        return (
          <Box key={a.id} flexDirection="column" marginTop={i === 0 ? 0 : 1}>
            <Box>
              <Text color={isSel ? 'black' : undefined} backgroundColor={isSel ? 'cyan' : undefined}>
                {isSel ? '▶ ' : '  '}
                <Text bold>{a.name}</Text>
                <Text dimColor> {a.id}</Text>
              </Text>
            </Box>
            <Box marginLeft={2}>
              <Text>
                <Text color={statusColor(a.status)}>● {a.status}</Text>
                <Text dimColor> · hb {fmtAge(a.last_heartbeat)}</Text>
                {a.tmux_session ? <Text dimColor> · tmux:{a.tmux_session}</Text> : null}
              </Text>
            </Box>
            <Box marginLeft={2}>
              {current ? (
                <Text>
                  <Text dimColor>↳ </Text>
                  <Text color="magenta">{truncate(current.title, 60)}</Text>
                </Text>
              ) : (
                <Text dimColor>↳ idle</Text>
              )}
            </Box>
          </Box>
        );
      })}
    </Box>
  );
};
