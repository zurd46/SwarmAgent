import React from 'react';
import { Box, Text } from 'ink';
import { workspaceRoot } from '../../shared/paths.js';

interface HeaderProps {
  view: string;
  agentCount: number;
  taskPending: number;
  taskActive: number;
  tmuxOk: boolean;
}

export const Header: React.FC<HeaderProps> = ({ view, agentCount, taskPending, taskActive, tmuxOk }) => {
  return (
    <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
      <Box justifyContent="space-between">
        <Text>
          <Text bold color="cyan">SwarmAgent</Text>
          <Text dimColor> · {workspaceRoot()}</Text>
        </Text>
        <Text>
          <Text dimColor>view: </Text>
          <Text color="yellow">{view}</Text>
        </Text>
      </Box>
      <Box gap={2}>
        <Text>
          <Text dimColor>agents </Text>
          <Text bold>{agentCount}</Text>
        </Text>
        <Text>
          <Text dimColor>pending </Text>
          <Text color="cyan">{taskPending}</Text>
        </Text>
        <Text>
          <Text dimColor>active </Text>
          <Text color="magenta">{taskActive}</Text>
        </Text>
        <Text>
          <Text dimColor>tmux </Text>
          <Text color={tmuxOk ? 'green' : 'red'}>{tmuxOk ? 'ok' : 'missing'}</Text>
        </Text>
      </Box>
    </Box>
  );
};
