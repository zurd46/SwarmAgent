import { customAlphabet } from 'nanoid';

const agentNano = customAlphabet('abcdefghijklmnopqrstuvwxyz0123456789', 6);
const taskNano = customAlphabet('0123456789abcdef', 8);

export function newAgentId(): string {
  return `a-${agentNano()}`;
}

export function newTaskId(): string {
  return `t-${taskNano()}`;
}

export function newKnowledgeId(): string {
  return `k-${taskNano()}`;
}

export function newMessageId(): string {
  return `m-${taskNano()}`;
}

export function newActivityId(): string {
  return `e-${taskNano()}`;
}
