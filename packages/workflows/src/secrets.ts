import { defineSecret, sh } from '@cikick/core';

/**
 * npm automation token used by `ReleasePlease` as a fallback for first publishes.
 * Import it in `cikick.fleet.ts` with `fromSecret(NpmToken, { repos: [...] })`.
 */
export const NpmToken = defineSecret({
  name: 'NPM_TOKEN',
  provider: 'npm',
  maxAgeDays: 90,
  description: 'npm token fallback for first publishes',
  rotation: sh`
    1. On npmjs.com, Access Tokens → Generate New Token → Granular Access Token.
    2. Scope it to the packages (or scope) this repo publishes, with read and write, and an expiry ≤ 90 days.
    3. Run \`cikick-fleet secrets rotate NPM_TOKEN\` and paste the token when prompted.
    4. Revoke the previous token on npmjs.com.
  `,
});
