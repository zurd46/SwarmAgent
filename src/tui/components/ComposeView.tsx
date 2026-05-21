import React, { useState, useEffect, useRef } from 'react';
import { Box, Text, useInput } from 'ink';
import TextInput from 'ink-text-input';
import { decomposePrompt, dispatchPlan, type TaskPlan, type DispatchResult } from '../../core/orchestrator.js';

type Phase = 'input' | 'planning' | 'review' | 'dispatching' | 'done' | 'error';

interface Props {
  onClose: () => void;
  onFlash: (msg: string, err?: boolean) => void;
}

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

export const ComposeView: React.FC<Props> = ({ onClose, onFlash }) => {
  const [phase, setPhase] = useState<Phase>('input');
  const [prompt, setPrompt] = useState('');
  const [maxAgents, setMaxAgents] = useState('4');
  const [focus, setFocus] = useState<'prompt' | 'max'>('prompt');
  const [plan, setPlan] = useState<TaskPlan | null>(null);
  const [result, setResult] = useState<DispatchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [spinIdx, setSpinIdx] = useState(0);
  const [bytesReceived, setBytesReceived] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (phase !== 'planning' && phase !== 'dispatching') return;
    const t0 = Date.now();
    const t = setInterval(() => {
      setSpinIdx((i) => (i + 1) % SPINNER.length);
      setElapsedMs(Date.now() - t0);
    }, 80);
    return () => clearInterval(t);
  }, [phase]);

  useInput((input, key) => {
    if (phase === 'input') {
      if (key.escape) {
        onClose();
        return;
      }
      if (key.tab) {
        setFocus((f) => (f === 'prompt' ? 'max' : 'prompt'));
        return;
      }
      if (key.return) {
        // Submit on Enter from either field. The TextInput's own onSubmit also
        // fires this, but having a parent handler guarantees Enter works even
        // when focus is on a non-text field or the inner handler misses it.
        if (prompt.trim()) runPlanning();
        return;
      }
    }
    if (phase === 'planning') {
      if (key.escape) {
        abortRef.current?.abort();
        return;
      }
    }
    if (phase === 'review') {
      if (key.escape) {
        setPhase('input');
        return;
      }
      if (input === 'y' || key.return) {
        runDispatch();
        return;
      }
      if (input === 'n') {
        setPhase('input');
        return;
      }
    }
    if (phase === 'done' || phase === 'error') {
      if (key.return || key.escape) onClose();
    }
  });

  const runPlanning = async () => {
    if (!prompt.trim()) return;
    setPhase('planning');
    setError(null);
    setBytesReceived(0);
    setElapsedMs(0);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const p = await decomposePrompt(prompt.trim(), {
        signal: ctrl.signal,
        onProgress: (chunk) => setBytesReceived((n) => n + chunk.length),
      });
      setPlan(p);
      setPhase('review');
    } catch (e) {
      setError((e as Error).message);
      setPhase('error');
    } finally {
      abortRef.current = null;
    }
  };

  const runDispatch = async () => {
    if (!plan) return;
    setPhase('dispatching');
    try {
      const r = await dispatchPlan(plan, { maxNewAgents: Number(maxAgents) || 4 });
      setResult(r);
      setPhase('done');
      onFlash(`Dispatched ${r.dispatched.filter((d) => d.status === 'dispatched').length}/${r.dispatched.length} tasks`);
    } catch (e) {
      setError((e as Error).message);
      setPhase('error');
    }
  };

  return (
    <Box
      borderStyle="double"
      borderColor="magenta"
      flexDirection="column"
      paddingX={2}
      paddingY={1}
      marginTop={1}
    >
      <Text bold color="magenta">Compose · Decompose a prompt and dispatch to agents</Text>

      {phase === 'input' && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={focus === 'prompt' ? 'cyan' : 'gray'}>
            {focus === 'prompt' ? '▶ ' : '  '}Prompt (Enter to plan)
          </Text>
          <Box marginLeft={2}>
            {focus === 'prompt' ? (
              <TextInput
                value={prompt}
                onChange={setPrompt}
                placeholder="Describe what you want done — the orchestrator splits it up"
                onSubmit={() => runPlanning()}
              />
            ) : (
              <Text dimColor>{prompt || '(empty)'}</Text>
            )}
          </Box>
          <Box marginTop={1}>
            <Text color={focus === 'max' ? 'cyan' : 'gray'}>
              {focus === 'max' ? '▶ ' : '  '}Max new agents to spawn
            </Text>
          </Box>
          <Box marginLeft={2}>
            {focus === 'max' ? (
              <TextInput value={maxAgents} onChange={setMaxAgents} onSubmit={() => runPlanning()} />
            ) : (
              <Text dimColor>{maxAgents}</Text>
            )}
          </Box>
          <Box marginTop={1}>
            <Text dimColor>[Tab] switch field  [Enter] plan with Claude  [Esc] cancel</Text>
          </Box>
        </Box>
      )}

      {phase === 'planning' && (
        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text color="yellow">{SPINNER[spinIdx]} </Text>
            Asking Claude to decompose…
            <Text dimColor> {(elapsedMs / 1000).toFixed(1)}s · {bytesReceived}B received</Text>
          </Text>
          <Box marginTop={1}>
            <Text dimColor>[Esc] cancel</Text>
          </Box>
        </Box>
      )}

      {phase === 'review' && plan && (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text bold>Plan: </Text>{plan.summary}
          </Text>
          <Box marginTop={1} flexDirection="column">
            {plan.tasks.map((t, i) => (
              <Box key={i} flexDirection="column" marginTop={i === 0 ? 0 : 1}>
                <Text>
                  <Text color="cyan">#{i + 1}</Text> <Text bold>{t.title}</Text>
                  {t.tags.length ? <Text dimColor> [{t.tags.join(', ')}]</Text> : null}
                  {t.dependencies.length ? (
                    <Text color="yellow"> ← depends on #{t.dependencies.map((d) => d + 1).join(', #')}</Text>
                  ) : null}
                </Text>
                {t.description && (
                  <Box marginLeft={3}>
                    <Text dimColor>{t.description}</Text>
                  </Box>
                )}
              </Box>
            ))}
          </Box>
          <Box marginTop={1}>
            <Text color="green">[y / Enter] dispatch</Text>
            <Text>  </Text>
            <Text color="yellow">[n] revise</Text>
            <Text>  </Text>
            <Text dimColor>[Esc] back to prompt</Text>
          </Box>
        </Box>
      )}

      {phase === 'dispatching' && (
        <Box marginTop={1}>
          <Text>
            <Text color="yellow">⠿ </Text>Creating tasks and dispatching to agents…
          </Text>
        </Box>
      )}

      {phase === 'done' && result && (
        <Box flexDirection="column" marginTop={1}>
          <Text bold color="green">Dispatch complete</Text>
          <Box flexDirection="column" marginTop={1}>
            {result.dispatched.map((d) => (
              <Text key={d.task.id}>
                <Text
                  color={d.status === 'dispatched' ? 'green' : d.status === 'queued' ? 'yellow' : 'red'}
                >
                  {d.status.padEnd(10)}
                </Text>
                <Text dimColor>{d.task.id} </Text>
                {d.task.title}
                {d.agent ? <Text color="cyan"> → {d.agent.name}</Text> : null}
                {d.note ? <Text dimColor> ({d.note})</Text> : null}
              </Text>
            ))}
          </Box>
          <Box marginTop={1}>
            <Text dimColor>[Enter/Esc] close</Text>
          </Box>
        </Box>
      )}

      {phase === 'error' && (
        <Box flexDirection="column" marginTop={1}>
          <Text color="red" bold>Error</Text>
          <Box marginTop={1}>
            <Text color="red">{error}</Text>
          </Box>
          <Box marginTop={1}>
            <Text dimColor>[Enter/Esc] close</Text>
          </Box>
        </Box>
      )}
    </Box>
  );
};
