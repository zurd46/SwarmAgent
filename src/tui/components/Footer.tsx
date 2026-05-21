import React from 'react';
import { Box, Text } from 'ink';

interface Props {
  message: string | null;
  isError: boolean;
}

const hint = '[p] prompt→dispatch  [6] stream  [7] diffs  [u] unstick  [Tab] focus  [n] task  [s] spawn  [a] attach  [k] kill  [r] release  [c] cancel  [d] delete  [1-7] views  [q] quit';

export const Footer: React.FC<Props> = ({ message, isError }) => {
  return (
    <Box borderStyle="round" borderColor="gray" paddingX={1} flexDirection="column">
      {message ? (
        <Text color={isError ? 'red' : 'green'}>{message}</Text>
      ) : (
        <Text dimColor>{hint}</Text>
      )}
    </Box>
  );
};
