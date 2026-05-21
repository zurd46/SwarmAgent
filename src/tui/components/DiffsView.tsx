import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Agent } from '../../shared/types.js';
import type { FileChange } from '../../core/diffs.js';
import { fmtAge, truncate } from '../util/format.js';

interface Props {
  changes: FileChange[];
  agents: Agent[];
}

const KIND_COLOR: Record<string, string> = {
  created: 'green',
  modified: 'yellow',
  deleted: 'red',
  unchanged: 'gray',
};

export const DiffsView: React.FC<Props> = ({ changes, agents }) => {
  const [sel, setSel] = useState(0);
  const [showBody, setShowBody] = useState(true);
  const nameById = new Map(agents.map((a) => [a.id, a.name]));

  useInput((input, key) => {
    if (key.upArrow) setSel((i) => Math.max(0, i - 1));
    if (key.downArrow) setSel((i) => Math.min(changes.length - 1, i + 1));
    if (input === ' ') setShowBody((v) => !v);
  });

  const active = changes[sel];

  return (
    <Box flexDirection="column" flexGrow={1}>
      <Box
        borderStyle="round"
        borderColor="cyan"
        flexDirection="column"
        paddingX={1}
      >
        <Text bold color="cyan">File Changes</Text>
        {changes.length === 0 && (
          <Text dimColor>
            (none yet — diffs are captured when agents acquire+release file locks)
          </Text>
        )}
        {changes.slice(0, 25).map((c, i) => {
          const isSel = i === sel;
          const who = nameById.get(c.agent_id ?? '') ?? c.agent_id ?? 'unknown';
          return (
            <Box key={c.id}>
              <Text color={isSel ? 'black' : undefined} backgroundColor={isSel ? 'cyan' : undefined}>
                {isSel ? '▶ ' : '  '}
                <Text color={KIND_COLOR[c.kind] ?? 'white'}>{c.kind.padEnd(9)} </Text>
                <Text color="yellow">{who.padEnd(14)}</Text>
                <Text>+{c.lines_added}/-{c.lines_removed} </Text>
                <Text>{truncate(c.path, 80)}</Text>
                <Text dimColor> · {fmtAge(c.created_at)}</Text>
              </Text>
            </Box>
          );
        })}
      </Box>

      {active && showBody && (
        <Box
          borderStyle="round"
          borderColor="gray"
          flexDirection="column"
          paddingX={1}
          flexGrow={1}
        >
          <Text>
            <Text bold>{active.path}</Text>
            <Text dimColor> · {active.kind} · +{active.lines_added}/-{active.lines_removed}</Text>
          </Text>
          {active.unified_diff ? (
            <Box flexDirection="column" marginTop={1}>
              {active.unified_diff.split('\n').slice(0, 60).map((line, i) => {
                let color: string | undefined;
                if (line.startsWith('+++') || line.startsWith('---')) color = 'cyan';
                else if (line.startsWith('@@')) color = 'magenta';
                else if (line.startsWith('+')) color = 'green';
                else if (line.startsWith('-')) color = 'red';
                return (
                  <Text key={i} color={color}>
                    {truncate(line, 200)}
                  </Text>
                );
              })}
              {active.unified_diff.split('\n').length > 60 && (
                <Text dimColor>… (diff truncated)</Text>
              )}
            </Box>
          ) : (
            <Text dimColor>(no diff body — file may be binary or oversize)</Text>
          )}
          <Box marginTop={1}>
            <Text dimColor>[↑↓] select  [space] hide body</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
};
