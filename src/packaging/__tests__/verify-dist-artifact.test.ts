// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cwd } from 'node:process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

interface VerifyDistArtifactOptions {
  distDir?: string;
  expectedBasePath?: string;
}

interface VerifyDistArtifactResult {
  ok: boolean;
  violations: string[];
  expectedBasePath: string;
  checkedFiles: {
    indexHtml: string;
    nojekyll: string;
    assetJsCount: number;
    assetReferenceCount: number;
  };
}

interface VerifyDistArtifactModule {
  REQUIRED_CSP_DIRECTIVES: string[];
  decodeHtmlEntities: (value: string) => string;
  normalizeBasePath: (basePath?: string) => string;
  verifyDistArtifact: (options?: VerifyDistArtifactOptions) => VerifyDistArtifactResult;
}

const VALID_CSP_UNESCAPED = [
  "default-src 'self'",
  "connect-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ');

const VALID_CSP_VITE_ESCAPED = VALID_CSP_UNESCAPED.replace(/'/g, '&#39;');

function buildHtml({
  cspContent = VALID_CSP_VITE_ESCAPED,
  scriptSrc = '/golf-asmr/assets/index-abc123.js',
  styleHref = '/golf-asmr/assets/index-def456.css',
  includeCsp = true,
}: {
  cspContent?: string;
  scriptSrc?: string;
  styleHref?: string;
  includeCsp?: boolean;
} = {}): string {
  const cspMeta = includeCsp
    ? `<meta http-equiv="Content-Security-Policy" content="${cspContent}">`
    : '';
  return `<!doctype html>
<html lang="ja">
  <head>
    ${cspMeta}
    <meta charset="UTF-8" />
    <script type="module" crossorigin src="${scriptSrc}"></script>
    <link rel="stylesheet" crossorigin href="${styleHref}">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>
`;
}

describe('verify-dist-artifact', () => {
  let verifier: VerifyDistArtifactModule;
  const tempDirs: string[] = [];

  function createFixtureDist({
    html = buildHtml(),
    includeIndexHtml = true,
    includeNojekyll = true,
    jsAssetContent = 'export const ready = true;\n',
  }: {
    html?: string;
    includeIndexHtml?: boolean;
    includeNojekyll?: boolean;
    jsAssetContent?: string;
  } = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'golf-asmr-dist-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    if (includeIndexHtml) {
      writeFileSync(join(dir, 'index.html'), html, 'utf8');
    }
    if (includeNojekyll) {
      writeFileSync(join(dir, '.nojekyll'), '', 'utf8');
    }
    writeFileSync(join(dir, 'assets', 'index-abc123.js'), jsAssetContent, 'utf8');
    writeFileSync(join(dir, 'assets', 'index-def456.css'), 'body { margin: 0; }\n', 'utf8');
    return dir;
  }

  beforeAll(async () => {
    const moduleUrl = pathToFileURL(resolve(cwd(), 'scripts/verify-dist-artifact.mjs')).href;
    verifier = (await import(moduleUrl)) as VerifyDistArtifactModule;
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('passes for a valid dist/ with Vite &#39;-escaped CSP and /golf-asmr/ asset paths', () => {
    const distDir = createFixtureDist();
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/golf-asmr/' });

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.expectedBasePath).toBe('/golf-asmr/');
    expect(result.checkedFiles.assetReferenceCount).toBe(2);
    expect(result.checkedFiles.assetJsCount).toBe(1);
  });

  it('passes for unescaped single-quote CSP and &#x27;/&apos; HTML entities', () => {
    const mixedCsp = VALID_CSP_UNESCAPED.replace(
      "connect-src 'none'",
      'connect-src &#x27;none&#x27;'
    ).replace("object-src 'none'", 'object-src &apos;none&apos;');
    const distDir = createFixtureDist({ html: buildHtml({ cspContent: mixedCsp }) });
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/golf-asmr/' });

    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it('passes for a custom base path and normalizes missing trailing slash', () => {
    const distDir = createFixtureDist({
      html: buildHtml({
        scriptSrc: '/custom-app/assets/index-abc123.js',
        styleHref: '/custom-app/assets/index-def456.css',
      }),
    });
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/custom-app' });

    expect(result.ok).toBe(true);
    expect(result.expectedBasePath).toBe('/custom-app/');
    expect(result.violations).toEqual([]);
  });

  it('fails when dist/index.html is missing', () => {
    const distDir = createFixtureDist({ includeIndexHtml: false });
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/golf-asmr/' });

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('Missing required entry file'))).toBe(true);
  });

  it('fails when dist/.nojekyll is missing', () => {
    const distDir = createFixtureDist({ includeNojekyll: false });
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/golf-asmr/' });

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('.nojekyll'))).toBe(true);
  });

  it('fails when any required CSP directive is missing', () => {
    const incompleteCsp = VALID_CSP_VITE_ESCAPED.replace('connect-src &#39;none&#39;; ', '');
    const distDir = createFixtureDist({ html: buildHtml({ cspContent: incompleteCsp }) });
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/golf-asmr/' });

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes("connect-src 'none'"))).toBe(true);
  });

  it('fails when root-absolute /assets/... or external URLs are present in index.html', () => {
    const distDir = createFixtureDist({
      html: buildHtml({
        scriptSrc: '/assets/index-abc123.js',
        styleHref: 'https://cdn.example.com/styles.css',
      }),
    });
    const result = verifier.verifyDistArtifact({ distDir, expectedBasePath: '/golf-asmr/' });

    expect(result.ok).toBe(false);
    expect(result.violations.some((v) => v.includes('/assets/index-abc123.js'))).toBe(true);
    expect(result.violations.some((v) => v.includes('External URL is forbidden'))).toBe(true);
  });

  it('fails when SharedArrayBuffer or Atomics appears in dist/assets/*.js', () => {
    const sabDir = createFixtureDist({
      jsAssetContent: 'const buf = new SharedArrayBuffer(16); console.log(buf);\n',
    });
    const sabResult = verifier.verifyDistArtifact({
      distDir: sabDir,
      expectedBasePath: '/golf-asmr/',
    });
    expect(sabResult.ok).toBe(false);
    expect(sabResult.violations.some((v) => v.includes('SharedArrayBuffer'))).toBe(true);

    const atomicsDir = createFixtureDist({
      jsAssetContent: 'const v = Atomics.load(new Int32Array(4), 0); console.log(v);\n',
    });
    const atomicsResult = verifier.verifyDistArtifact({
      distDir: atomicsDir,
      expectedBasePath: '/golf-asmr/',
    });
    expect(atomicsResult.ok).toBe(false);
    expect(atomicsResult.violations.some((v) => v.includes('SharedArrayBuffer / Atomics'))).toBe(
      true
    );
  });
});
