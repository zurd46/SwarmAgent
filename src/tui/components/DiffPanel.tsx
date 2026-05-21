import React from 'react';
import { Box, Text } from 'ink';
import type { FileChange } from '../../core/diffs.js';
import { fmtAge, truncate } from '../util/format.js';

interface Props {
  taskId: string | null;
  taskTitle?: string | null;
  changes: FileChange[];
  maxLines?: number;
}

const KIND_COLOR: Record<FileChange['kind'], string> = {
  created: 'green',
  modified: 'yellow',
  deleted: 'red',
  unchanged: 'gray',
};

function basename(p: string): string {
  const i = p.lastIndexOf('/');
  return i >= 0 ? p.slice(i + 1) : p;
}

function shortPath(p: string, width: number): string {
  if (p.length <= width) return p;
  const parts = p.split('/');
  if (parts.length <= 2) return truncate(p, width);
  return truncate('…/' + parts.slice(-2).join('/'), width);
}

export const DiffPanel: React.FC<Props> = ({ taskId, taskTitle, changes, maxLines = 24 }) => {
  if (!taskId) {
    return (
      <Box borderStyle="round" borderColor="gray" flexDirection="column" paddingX={1} flexGrow={1}>
        <Text bold color="cyan">Diff</Text>
        <Text dimColor>(no task selected)</Text>
      </Box>
    );
  }

  const totals = changes.reduce(
    (acc, c) => {
      acc.added += c.lines_added;
      acc.removed += c.lines_removed;
      return acc;
    },
    { added: 0, removed: 0 },
  );

  return (
    <Box
      borderStyle="round"
      borderColor="gray"
      flexDirection="column"
      paddingX={1}
      flexGrow={1}
    >
      <Text>
        <Text bold color="cyan">Diff</Text>
        <Text dimColor> · {taskId}</Text>
        {taskTitle ? <Text dimColor> · {truncate(taskTitle, 40)}</Text> : null}
        {changes.length > 0 && (
          <>
            <Text dimColor> · {changes.length} file{changes.length === 1 ? '' : 's'}</Text>
            <Text color="green"> +{totals.added}</Text>
            <Text color="red"> -{totals.removed}</Text>
          </>
        )}
      </Text>

      {changes.length === 0 && (
        <Text dimColor>(no recorded changes — agent has not released any locks for this task yet)</Text>
      )}

      {changes.map((c) => (
        <FileBlock key={c.id} change={c} maxLines={maxLines} />
      ))}
    </Box>
  );
};

const FileBlock: React.FC<{ change: FileChange; maxLines: number }> = ({ change, maxLines }) => {
  const header = (
    <Text>
      <Text color={KIND_COLOR[change.kind]} bold>
        {change.kind.padEnd(9)}
      </Text>
      <Text> {shortPath(change.path, 60)} </Text>
      <Text color="green">+{change.lines_added}</Text>
      <Text color="red"> -{change.lines_removed}</Text>
      <Text dimColor> · {fmtAge(change.created_at)}</Text>
    </Text>
  );

  if (!change.unified_diff) {
    return (
      <Box flexDirection="column" marginTop={1}>
        {header}
        <Text dimColor>  (no diff body — binary or oversize)</Text>
      </Box>
    );
  }

  const lines = change.unified_diff.split('\n');
  // Skip the first two lines (file headers) since we render our own.
  const body = lines.slice(2, 2 + maxLines);
  const more = lines.length - 2 - body.length;

  return (
    <Box flexDirection="column" marginTop={1}>
      {header}
      {body.map((line, i) => (
        <DiffLine key={i} line={line} />
      ))}
      {more > 0 && <Text dimColor>  … {more} more line{more === 1 ? '' : 's'}</Text>}
    </Box>
  );
};

const DiffLine: React.FC<{ line: string }> = ({ line }) => {
  if (line.startsWith('+++') || line.startsWith('---')) {
    return <Text dimColor>{truncate(line, 100)}</Text>;
  }
  if (line.startsWith('@@')) {
    return <Text color="cyan">{truncate(line, 100)}</Text>;
  }
  if (line.startsWith('+')) {
    return <Text color="green">{truncate(line, 100)}</Text>;
  }
  if (line.startsWith('-')) {
    return <Text color="red">{truncate(line, 100)}</Text>;
  }
  return <Text dimColor>{truncate(line, 100)}</Text>;
};
