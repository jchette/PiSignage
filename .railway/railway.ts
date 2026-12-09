// Railway infrastructure-as-code for the PiSignage cloud control plane
// (replaces the old railway.toml). One service: the Fastify server, which also
// serves the built React dashboard from the same origin. The build compiles
// only what the server needs (shared protocol -> dashboard -> server) and
// skips the Pi agent. Env vars are deliberately unmanaged (secrets stay in
// Railway's dashboard, never in git).
//
// To change service settings: edit this file, preview with
// `npx @railway/cli config plan`, then `npx @railway/cli config apply`.
import { defineRailway, github, project, service } from 'railway/iac';
// This repository manages only its own resources in the environment. Other
// repositories export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
// (Ownership label only — must match [a-zA-Z0-9._-]+, so it can't be the
// service's "@pisignage/server" name that `config migrate` tried to use.)
export const partial = 'pisignage-server';
export default defineRailway(() => {
  const _pisignageserver = service('@pisignage/server', {
    source: github('jchette/PiSignage', { branch: 'main', checkSuites: false, rootDirectory: '/' }),
    build: {
      buildCommand:
        'npm run build:shared && npm run build -w @pisignage/dashboard && npm run build -w @pisignage/server',
      buildEnvironment: 'V3',
      builder: 'NIXPACKS',
      watchPatterns: ['/apps/server/**', '/apps/dashboard/**', '/packages/shared/**'],
    },
    start: 'npm run start -w @pisignage/server',
    healthcheck: '/health',
    healthcheckTimeout: 30,
    replicas: { 'us-east4-eqdc4a': 1 },
    deploy: {
      // "ALWAYS" (not "ON_FAILURE") so the scheduled daily self-restart in
      // apps/server/src/index.ts (works around a memory leak in @libsql/client,
      // see CLAUDE.md) actually gets restarted — ON_FAILURE ignores a clean
      // exit(0). `railway config migrate` did NOT carry this over from the old
      // railway.toml; don't drop it. (No retry cap: Railway ignores one under
      // ALWAYS, so setting it only shows up as permanent plan drift.)
      restartPolicyType: 'ALWAYS',
      limitOverride: { containers: { cpu: 1, memoryBytes: 1000000000 } },
    },
    networking: { privateNetworkEndpoint: 'pisignageserver' },
  });

  return project('PiSignage', {
    variables: { managed: false },
    resources: [_pisignageserver],
  });
});
