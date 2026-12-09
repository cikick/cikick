export interface SettingsPolicy {
  defaultWorkflowPermissions?: 'read' | 'write';
  canApprovePullRequestReviews?: boolean;
  allowedActions?: 'all' | 'local_only' | 'selected';
  selectedActions?: {
    githubOwnedAllowed?: boolean;
    verifiedAllowed?: boolean;
    patternsAllowed?: string[];
  };
  requireRuleset?: { branch: string };
}

import type { Rotation } from '@cikick/core';

/** Ordered steps, or one Markdown string (use the `md` tag in cikick.fleet.ts to strip indentation). */
export type { Rotation };

export interface SecretPolicy {
  name: string;
  scope: 'repo' | 'env';
  environment?: string;
  maxAgeDays: number;
  /** Ordered human steps to rotate this secret (e.g. create a PAT, authorize SSO for the org). Never put secret values here. */
  rotation?: Rotation;
  repos?: string[];
  group?: string;
}

export interface FleetConfig {
  repos: string[];
  groups?: Record<string, string[]>;
  settingsPolicy?: SettingsPolicy;
  secretPolicies?: SecretPolicy[];
  /** Max repositories (and per-repo requests) processed in parallel when scanning. Default 8. */
  concurrency?: number;
}

export interface RepoRef {
  owner: string;
  repo: string;
  full: string;
}
