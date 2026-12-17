import { describe, expect, it } from 'vitest';

import { AVAILABLE_RUNTIMES } from './runtime';
import { schema } from './v4/schema';
import schemaJson from './v4/schema.json';

describe('AVAILABLE_RUNTIMES', () => {
  it('accepts Node.js 26', () => {
    expect(AVAILABLE_RUNTIMES).toContain('node-26');
  });

  it('matches the runtime enum of the TypeScript and the published JSON schema', () => {
    expect(schema.$defs.runtimes.enum).toEqual(AVAILABLE_RUNTIMES);
    expect(schemaJson.$defs.runtimes.enum).toEqual(AVAILABLE_RUNTIMES);
  });
});
