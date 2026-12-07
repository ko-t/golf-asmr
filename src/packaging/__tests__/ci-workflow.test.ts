// @vitest-environment node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cwd } from 'node:process';
import { describe, expect, it } from 'vitest';

const ROOT = cwd();
const WORKFLOW_PATH = resolve(ROOT, '.github/workflows/ci-deploy.yml');
const NOJEKYLL_PATH = resolve(ROOT, 'public/.nojekyll');
const PACKAGE_JSON_PATH = resolve(ROOT, 'package.json');
const DEPLOYMENT_DOC_PATH = resolve(ROOT, 'docs/deployment.md');

function readWorkflow(): string {
  return readFileSync(WORKFLOW_PATH, 'utf8');
}

function extractJobSection(yaml: string, jobName: string): string {
  const marker = `\n  ${jobName}:\n`;
  const start = yaml.indexOf(marker);
  if (start === -1) {
    throw new Error(`Job "${jobName}" not found in workflow.`);
  }
  const rest = yaml.slice(start + marker.length);
  const nextJobMatch = rest.match(/\n {2}[a-zA-Z0-9_-]+:\n/);
  const end = nextJobMatch?.index ?? rest.length;
  return rest.slice(0, end);
}

describe('ci-deploy workflow and packaging contracts', () => {
  it('provides public/.nojekyll, package.json verify:dist script, and docs/deployment.md', () => {
    expect(existsSync(NOJEKYLL_PATH)).toBe(true);
    expect(readFileSync(NOJEKYLL_PATH, 'utf8')).toBe('');

    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['verify:dist']).toBe('node scripts/verify-dist-artifact.mjs');

    expect(existsSync(DEPLOYMENT_DOC_PATH)).toBe(true);
    const doc = readFileSync(DEPLOYMENT_DOC_PATH, 'utf8');
    expect(doc).toContain('github-pages');
    expect(doc).toContain('rollback-*');
    expect(doc).toContain('v*');
    expect(doc).toContain('git revert');
    expect(doc).toContain('workflow_dispatch');
  });

  it('uses only official GitHub actions/* major tags and zero secrets references', () => {
    const yaml = readWorkflow();
    const usesMatches = [...yaml.matchAll(/uses:\s*([^\s#]+)/g)].map((m) => m[1]);

    expect(usesMatches.length).toBeGreaterThanOrEqual(7);
    for (const actionRef of usesMatches) {
      expect(actionRef).toMatch(/^actions\/[a-z0-9-]+@v\d+$/);
    }

    expect(yaml).not.toMatch(/\bsecrets\./);
  });

  it('enforces least-privilege permissions and strict Ref gating on deploy and smoke', () => {
    const yaml = readWorkflow();
    const header = yaml.slice(0, yaml.indexOf('\njobs:\n'));

    expect(header).toMatch(/pull_request:/);
    expect(header).toMatch(/push:/);
    expect(header).toMatch(/workflow_dispatch:/);
    expect(header).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    expect(header).not.toContain('pages: write');
    expect(header).not.toContain('id-token: write');

    const ciJob = extractJobSection(yaml, 'ci');
    const deployJob = extractJobSection(yaml, 'deploy');
    const smokeJob = extractJobSection(yaml, 'smoke');

    expect(ciJob).not.toContain('pages: write');
    expect(ciJob).not.toContain('id-token: write');

    expect(deployJob).toContain('pages: write');
    expect(deployJob).toContain('id-token: write');
    expect(deployJob).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(deployJob).toContain("startsWith(github.ref, 'refs/tags/rollback-')");
    expect(deployJob).toContain("startsWith(github.ref, 'refs/tags/v')");

    expect(smokeJob).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    expect(smokeJob).not.toContain('pages: write');
    expect(smokeJob).toContain("github.event_name == 'push' && github.ref == 'refs/heads/main'");
    expect(smokeJob).toContain("startsWith(github.ref, 'refs/tags/rollback-')");
  });

  it('runs all 9 CI quality/build/E2E gates in order and uploads hidden files for pages-dist', () => {
    const ciJob = extractJobSection(readWorkflow(), 'ci');
    const orderedCommands = [
      'npm ci',
      'npm run format:check',
      'npm run lint',
      'npm run typecheck',
      'npm run check:invariants',
      'npm run test:coverage',
      'npm run build',
      'npm run verify:dist',
      'npx playwright install --with-deps chromium',
      'npm run test:e2e',
    ];

    let previousIndex = -1;
    for (const cmd of orderedCommands) {
      const idx = ciJob.indexOf(cmd);
      expect(idx, `Expected CI command "${cmd}"`).toBeGreaterThan(previousIndex);
      previousIndex = idx;
    }

    expect(ciJob).toContain('VITE_BASE_PATH: /golf-asmr/');
    expect(ciJob).toContain('if: failure()');
    expect(ciJob).toContain('path: test-results');
    expect(ciJob).toContain('name: pages-dist');
    expect(ciJob).toContain('include-hidden-files: true');
  });

  it('deploys verified dist without checkout or rebuild and re-verifies .nojekyll', () => {
    const deployJob = extractJobSection(readWorkflow(), 'deploy');

    expect(deployJob).toContain('needs: ci');
    expect(deployJob).toContain('name: github-pages');
    expect(deployJob).toContain('page_url: ${{ steps.deployment.outputs.page_url }}');
    expect(deployJob).not.toContain('actions/checkout');
    expect(deployJob).not.toContain('npm run build');

    const orderedSteps = [
      'actions/download-artifact@v4',
      'test -f dist/.nojekyll && test -f dist/index.html',
      'actions/configure-pages@v5',
      'actions/upload-pages-artifact@v3',
      'actions/deploy-pages@v4',
    ];
    let previousIndex = -1;
    for (const stepMarker of orderedSteps) {
      const idx = deployJob.indexOf(stepMarker);
      expect(idx, `Expected deploy step "${stepMarker}"`).toBeGreaterThan(previousIndex);
      previousIndex = idx;
    }
  });

  it('verifies live GitHub Pages response in smoke job with timeouts, 5x10s retry, and CSP checks', () => {
    const smokeJob = extractJobSection(readWorkflow(), 'smoke');

    expect(smokeJob).toContain('needs: deploy');
    expect(smokeJob).toContain('PAGE_URL: ${{ needs.deploy.outputs.page_url }}');
    expect(smokeJob).toContain('curl -fsSL --connect-timeout 10 --max-time 20 "$PAGE_URL"');
    expect(smokeJob).toContain('for attempt in 1 2 3 4 5');
    expect(smokeJob).toContain('sleep 10');
    expect(smokeJob).toContain('http-equiv="Content-Security-Policy"');
    expect(smokeJob).toContain("connect-src ('|&#39;|&apos;)none('|&#39;|&apos;)");
    expect(smokeJob).toContain('/golf-asmr/assets/');
  });
});
