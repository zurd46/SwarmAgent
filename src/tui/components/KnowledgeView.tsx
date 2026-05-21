import React from 'react';
import { Box, Text } from 'ink';
import type { Agent, Knowledge } from '../../shared/types.js';
import { fmtAge, truncate } from '../util/format.js';

interface Props {
  entries: Knowledge[];
  agents: Agent[];
}

const KIND_COLORS: Record<string, string> = {
  finding: 'cyan',
  decision: 'green',
  warning: 'yellow',
  snippet: 'magenta',
  reference: 'blue',
};

export const KnowledgeView: React.FC<Props> = ({ entries, agents }) => {
  const nameById = new Map(agents.map((a) => [a.id, a.name]));
  return (
    <Box borderStyle="round" borderColor="gray" flexDirection="column" paddingX={1} flexGrow={1}>
      <Text bold color="cyan">Knowledge Base</Text>
      {entries.length === 0 && <Text dimColor>(empty — agents publish learnings here)</Text>}
      {entries.slice(0, 30).map((k) => (
        <Box key={k.id} flexDirection="column" marginTop={1}>
          <Text>
            <Text color={KIND_COLORS[k.kind] ?? 'white'}>[{k.kind}] </Text>
            <Text bold>{k.title}</Text>
            <Text dimColor> · {nameById.get(k.agent_id) ?? k.agent_id} · {fmtAge(k.created_at)}</Text>
          </Text>
          <Box marginLeft={2}>
            <Text dimColor>{truncate(k.content, 200)}</Text>
          </Box>
        </Box>
      ))}
    </Box>
  );
};
