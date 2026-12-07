#!/usr/bin/env node
/**
 * Independent static artifact verifier for GitHub Pages deployment (`dist/`).
 *
 * Enforces:
 *  - NFR6.1: `dist/index.html` exists and is non-empty
 *  - NFR3.3 / NFR6.1: `dist/.nojekyll` exists (copied from `public/.nojekyll`)
 *  - NFR3.1: `<meta http-equiv="Content-Security-Policy">` includes all 8 required
 *            directives after decoding HTML attribute entities
 *  - NFR3.1 / NFR6.1: Every `<script src>` and `<link href>` starts with the expected
 *            base path (no root-absolute `/assets/...` or external `http(s)://` / `//`)
 *  - NFR3.4 / C-05: No `SharedArrayBuffer` / `Atomics` references in `dist/assets/*.js`
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_CSP_DIRECTIVES = [
  "default-src 'self'",
  "connect-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'self'",
];

const HTML_ENTITY_MAP = {
  '&#39;': "'",
  '&#x27;': "'",
  '&apos;': "'",
  '&quot;': '"',
  '&amp;': '&',
};

const HTML_ENTITY_RE = /&#39;|&#x27;|&apos;|&quot;|&amp;/gi;
const META_TAG_RE = /<meta\b[^>]*>/gi;
const ATTR_RE = /([a-zA-Z0-9:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ASSET_TAG_RE = /<(script|link)\b[^>]*>/gi;
const EXTERNAL_SCHEME_RE = /^(?:https?:)?\/\//i;
const FORBIDDEN_SAB_RE = /\b(?:SharedArrayBuffer|Atomics)\b/;

export function decodeHtmlEntities(value) {
  return value.replace(HTML_ENTITY_RE, (entity) => HTML_ENTITY_MAP[entity.toLowerCase()] ?? entity);
}

export function normalizeBasePath(basePath) {
  const trimmed = String(basePath ?? '/golf-asmr/').trim();
  if (!trimmed || trimmed === '/') {
    return '/';
  }
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeadingSlash.endsWith('/') ? withLeadingSlash : `${withLeadingSlash}/`;
}

function parseAttributes(tag) {
  const attrs = new Map();
  ATTR_RE.lastIndex = 0;
  let match;
  while ((match = ATTR_RE.exec(tag)) !== null) {
    const name = match[1].toLowerCase();
    const rawValue = match[2] ?? match[3] ?? '';
    attrs.set(name, rawValue);
  }
  return attrs;
}

function extractCspContent(html) {
  META_TAG_RE.lastIndex = 0;
  let match;
  while ((match = META_TAG_RE.exec(html)) !== null) {
    const attrs = parseAttributes(match[0]);
    const httpEquiv = attrs.get('http-equiv');
    if (httpEquiv && httpEquiv.trim().toLowerCase() === 'content-security-policy') {
      const content = attrs.get('content');
      if (typeof content === 'string') {
        return decodeHtmlEntities(content);
      }
    }
  }
  return null;
}

function normalizeDirective(directive) {
  return directive.trim().replace(/\s+/g, ' ');
}

function extractAssetReferences(html) {
  const references = [];
  ASSET_TAG_RE.lastIndex = 0;
  let match;
  while ((match = ASSET_TAG_RE.exec(html)) !== null) {
    const tagName = match[1].toLowerCase();
    const attrs = parseAttributes(match[0]);
    const attrName = tagName === 'script' ? 'src' : 'href';
    const rawUrl = attrs.get(attrName);
    if (typeof rawUrl === 'string') {
      references.push({
        tag: tagName,
        attr: attrName,
        url: decodeHtmlEntities(rawUrl).trim(),
      });
    }
  }
  return references;
}

function collectAssetJsFiles(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  const results = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectAssetJsFiles(fullPath));
    } else if (extname(entry) === '.js' || extname(entry) === '.mjs') {
      results.push(fullPath);
    }
  }
  return results;
}

export function verifyDistArtifact(options = {}) {
  const distDir = resolve(options.distDir ?? join(process.cwd(), 'dist'));
  const expectedBasePath = normalizeBasePath(
    options.expectedBasePath ?? process.env.VITE_BASE_PATH ?? '/golf-asmr/'
  );
  const violations = [];

  const indexHtmlPath = join(distDir, 'index.html');
  const nojekyllPath = join(distDir, '.nojekyll');
  const assetsDir = join(distDir, 'assets');

  let html = '';
  if (!existsSync(indexHtmlPath)) {
    violations.push(`[NFR6.1] Missing required entry file: ${indexHtmlPath}`);
  } else {
    html = readFileSync(indexHtmlPath, 'utf8');
    if (html.trim().length === 0) {
      violations.push(`[NFR6.1] Entry file is empty: ${indexHtmlPath}`);
    }
  }

  if (!existsSync(nojekyllPath)) {
    violations.push(`[NFR3.3] Missing required GitHub Pages marker file: ${nojekyllPath}`);
  }

  let assetReferenceCount = 0;
  if (html.trim().length > 0) {
    const cspContent = extractCspContent(html);
    if (!cspContent) {
      violations.push(
        '[NFR3.1] Missing <meta http-equiv="Content-Security-Policy" content="..."> in dist/index.html.'
      );
    } else {
      const actualDirectives = new Set(
        cspContent
          .split(';')
          .map(normalizeDirective)
          .filter((entry) => entry.length > 0)
      );
      for (const required of REQUIRED_CSP_DIRECTIVES) {
        if (!actualDirectives.has(required)) {
          violations.push(`[NFR3.1] Missing required CSP directive: "${required}"`);
        }
      }
    }

    const references = extractAssetReferences(html);
    assetReferenceCount = references.length;
    if (references.length === 0) {
      violations.push(
        '[NFR6.1] No <script src> or <link href> asset references found in dist/index.html.'
      );
    }
    for (const ref of references) {
      if (EXTERNAL_SCHEME_RE.test(ref.url)) {
        violations.push(
          `[NFR3.1] External URL is forbidden in <${ref.tag} ${ref.attr}>: "${ref.url}"`
        );
      } else if (!ref.url.startsWith(expectedBasePath)) {
        violations.push(
          `[NFR6.1] Asset reference <${ref.tag} ${ref.attr}="${ref.url}"> must start with expected base path "${expectedBasePath}".`
        );
      }
    }
  }

  const assetJsFiles = collectAssetJsFiles(assetsDir);
  for (const jsFile of assetJsFiles) {
    const content = readFileSync(jsFile, 'utf8');
    if (FORBIDDEN_SAB_RE.test(content)) {
      const relPath = relative(distDir, jsFile).replace(/\\/g, '/');
      violations.push(
        `[NFR3.4] Forbidden SharedArrayBuffer / Atomics reference detected in dist/${relPath}.`
      );
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    expectedBasePath,
    checkedFiles: {
      indexHtml: indexHtmlPath,
      nojekyll: nojekyllPath,
      assetJsCount: assetJsFiles.length,
      assetReferenceCount,
    },
  };
}

function runCli() {
  const result = verifyDistArtifact();
  if (!result.ok) {
    console.error(`[verify-dist-artifact] FAIL (${result.violations.length} violation(s)):`);
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.log(
    `[verify-dist-artifact] PASS (base=${result.expectedBasePath}, refs=${result.checkedFiles.assetReferenceCount}, jsAssets=${result.checkedFiles.assetJsCount}, cspDirectives=${REQUIRED_CSP_DIRECTIVES.length}).`
  );
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  runCli();
}
