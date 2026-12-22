import { AI_CAPABILITIES, isAiCapability, type AiCapability } from './register.ts';

/** Capabilities owned by the ontology proposal face of the AI extension. */
export const AI_ONTOLOGY_CAPABILITIES: readonly AiCapability[] = Object.freeze(
  AI_CAPABILITIES.filter((capability) => capability.startsWith('ai.ontology.')),
);

export function isAiOntologyCapability(value: string): boolean {
  return isAiCapability(value) && value.startsWith('ai.ontology.');
}
