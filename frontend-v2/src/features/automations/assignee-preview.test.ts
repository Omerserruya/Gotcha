import { describe, expect, it } from 'vitest';

import { assigneePreview } from './assignee-words';

describe('★ the assigned person’s message, as the customer reads it (Omer, 2026-11-26)', () => {
  it.each([
    ['{agentName} from {businessName}', 'דנה from Teva'],
    ['{agent_name} from {business_name}', 'דנה from Teva'],
    ['היי, אני {שם הנציג} מ‑{שם העסק}', 'היי, אני דנה מ‑Teva'],
    ['{שם הנציג} {שם הנציג}', 'דנה דנה'],
    ['no token at all', 'no token at all'],
    ['{agentname} stays as written', '{agentname} stays as written'],
  ])('%s', (text, want) => {
    expect(assigneePreview(text, 'דנה', 'Teva')).toBe(want);
  });
});
