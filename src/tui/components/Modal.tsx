import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';

export interface ModalField {
  key: string;
  label: string;
  placeholder?: string;
  required?: boolean;
  defaultValue?: string;
}

interface Props {
  title: string;
  fields: ModalField[];
  onSubmit: (values: Record<string, string>) => void;
  onCancel: () => void;
}

export const Modal: React.FC<Props> = ({ title, fields, onSubmit, onCancel }) => {
  const [values, setValues] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const f of fields) init[f.key] = f.defaultValue ?? '';
    return init;
  });
  const [focus, setFocus] = useState(0);

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (key.tab || key.downArrow) {
      setFocus((f) => (f + 1) % fields.length);
      return;
    }
    if (key.upArrow) {
      setFocus((f) => (f - 1 + fields.length) % fields.length);
      return;
    }
    if (key.return) {
      // Validate required
      const missing = fields.find((f) => f.required && !values[f.key]?.trim());
      if (missing) {
        setFocus(fields.indexOf(missing));
        return;
      }
      onSubmit(values);
    }
  });

  return (
    <Box
      borderStyle="double"
      borderColor="yellow"
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      marginTop={1}
    >
      <Text bold color="yellow">{title}</Text>
      <Box marginTop={1} flexDirection="column">
        {fields.map((f, i) => (
          <Box key={f.key} flexDirection="column" marginBottom={1}>
            <Text color={focus === i ? 'cyan' : 'gray'}>
              {focus === i ? '▶ ' : '  '}
              {f.label}{f.required ? <Text color="red"> *</Text> : null}
            </Text>
            <Box marginLeft={2}>
              {focus === i ? (
                <TextInput
                  value={values[f.key] ?? ''}
                  placeholder={f.placeholder ?? ''}
                  onChange={(v) => setValues((s) => ({ ...s, [f.key]: v }))}
                  onSubmit={() => {
                    if (i < fields.length - 1) {
                      setFocus(i + 1);
                    } else {
                      const missing = fields.find((ff) => ff.required && !values[ff.key]?.trim());
                      if (missing) {
                        setFocus(fields.indexOf(missing));
                        return;
                      }
                      onSubmit(values);
                    }
                  }}
                />
              ) : (
                <Text dimColor>{values[f.key] || f.placeholder || '—'}</Text>
              )}
            </Box>
          </Box>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text dimColor>[Enter] submit  [Tab/↑↓] next field  [Esc] cancel</Text>
      </Box>
    </Box>
  );
};
