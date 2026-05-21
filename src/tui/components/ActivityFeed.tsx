import React from 'react';
import { Box, Text } from 'ink';
import type { Agent, ActivityEntry } from '../../shared/types.js';
import { fmtAge, truncate } from '../util/format.js';

interface Props {
  activity: ActivityEntry[];
  agents: Agent[];
}

const KIND_COLORS: Record<string, string> = {
  register: 'cyan',
  claim: 'yellow',
  start: 'magenta',
  progress: 'white',
  complete: 'green',
  fail: 'red',
  block: 'red',
  release: 'yellow',
  lock: 'blue',
  unlock: 'blue',
  knowledge: 'cyan',
  message: 'magenta',
  stop: 'gray',
  'lock-takeover': 'red',
};

export const ActivityFeed: React.FC<Props> = ({ activity, agents }) => {
  const nameById = new Map(agents.map((a) => [a.id, a.name]));
  return (
    <Box borderStyle="round" borderColor="gray" flexDirection="column" paddingX={1} flexGrow={1}>
      <Text bold color="cyan">Activity</Text>
      {activity.length === 0 && <Text dimColor>(no activity yet)</Text>}
      {activity.slice(0, 30).map((e) => (
        <Box key={e.id}>
          <Text>
            <Text dimColor>{fmtAge(e.created_at).padStart(4)} </Text>
            <Text color={KIND_COLORS[e.kind] ?? 'white'}>{e.kind.padEnd(8)} </Text>
            <Text color="yellow">{(nameById.get(e.agent_id) ?? e.agent_id).padEnd(12)}</Text>
            <Text> {truncate(e.message, 80)}</Text>
          </Text>
        </Box>
      ))}
    </Box>
  );
};
