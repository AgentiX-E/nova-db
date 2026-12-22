import { NovaError } from './errors.ts';

/** Closed capability set declared by the unified AI extension. */
export const AI_CAPABILITIES = [
  'ai.llm',
  'ai.embedding',
  'ai.ontology.learning',
  'ai.ontology.grounding',
  'ai.ontology.sync',
] as const;

export type AiCapability = (typeof AI_CAPABILITIES)[number];

export function isAiCapability(value: string): value is AiCapability {
  return (AI_CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Validate and de-duplicate a requested capability list. Unknown capabilities
 * are rejected instead of being ignored.
 */
export function normalizeAiCapabilities(capabilities: readonly string[]): readonly AiCapability[] {
  const out: AiCapability[] = [];
  for (const capability of capabilities) {
    if (!isAiCapability(capability)) {
      throw new NovaError('E_AI_BAD_REQUEST', `capability ${capability} is outside the AI closed set`, {
        capability,
      });
    }
    if (!out.includes(capability)) out.push(capability);
  }
  return out;
}
