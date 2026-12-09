import { App } from '../src/app.js';
import { defineSecret, secret, secretsManifest } from '../src/secrets.js';
import { describe, expect, it } from 'vitest';

describe('defineSecret', () => {
  const Tok = defineSecret({ name: 'TOK', maxAgeDays: 30, rotation: ['make new', 'revoke old'] });

  it('registers a decl with rotation from a definition', () => {
    const app = new App();
    expect(secret(app, Tok)).toBe('${{ secrets.TOK }}');
    expect(secretsManifest(app)).toEqual([
      { name: 'TOK', scope: 'repo', maxAgeDays: 30, rotation: ['make new', 'revoke old'] },
    ]);
  });

  it('lets opts and a renamed spread override the definition', () => {
    const app = new App();
    secret(app, { ...Tok, name: 'OTHER' }, { maxAgeDays: 10, description: undefined });
    expect(secretsManifest(app)[0]).toMatchObject({ name: 'OTHER', maxAgeDays: 10 });
  });

  it('is frozen', () => {
    expect(Object.isFrozen(Tok)).toBe(true);
    expect(Object.isFrozen(Tok.rotation)).toBe(true);
  });
});
