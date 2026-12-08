import type { Persona } from './types.js';

export const PERSONA_LABELS: Record<Persona, { label: string; emoji: string; accent: string }> = {
  raccoon: { label: 'RACCOON', emoji: '🦝', accent: '#f59e0b' },
  toddler: { label: 'TODDLER', emoji: '👶', accent: '#38bdf8' },
  gremlin: { label: 'GREMLIN', emoji: '👾', accent: '#4ade80' },
};
