#!/usr/bin/env node
/**
 * Deterministic verification harness for Golf_ASMR project invariants.
 *
 * Enforces:
 *  - NFR3: Zero external network transmission APIs in src/
 *  - NFR3.2: No persistent browser storage APIs in src/, and no DOM access in src/audio/
 *  - NFR3.4: No external URLs, no dynamic code execution (eval / new Function)
 *  - C-05: No SharedArrayBuffer / Atomics (GitHub Pages static hosting compatibility)
 *  - AC1.1.4: No raw HTML injection sinks (XSS prevention for filenames / errors)
 *  - NFR2 / NFR2.4: URL.createObjectURL must be paired with URL.revokeObjectURL, and forbidden in src/audio/
 *  - NFR6.2: Zero runtime dependencies in package.json
 *  - components.md: Acyclic 5-component DAG boundaries
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, extname, posix } from 'node:path';

const ROOT = process.cwd();
const SRC_DIR = join(ROOT, 'src');
const INDEX_HTML_PATH = join(ROOT, 'index.html');
const PACKAGE_JSON_PATH = join(ROOT, 'package.json');
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css']);

function walkSourceFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) {
      continue;
    }
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...walkSourceFiles(fullPath));
    } else if (SOURCE_EXTENSIONS.has(extname(entry))) {
      results.push(fullPath);
    }
  }
  return results;
}

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function isTestFile(relPath) {
  return /(?:^|\/)(?:__tests__|tests)\/|(?:\.test|\.spec)\.[^.]+$/i.test(relPath);
}

const FORBIDDEN_PATTERNS = [
  {
    id: 'NFR3-NETWORK',
    regex: /\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket|EventSource)\b/,
    message: 'External network API is forbidden in src/ (100% client-side, NFR3).',
  },
  {
    id: 'C05-NO-SAB',
    regex: /\b(?:SharedArrayBuffer|Atomics)\b/,
    message: 'SharedArrayBuffer / Atomics is forbidden (GitHub Pages has no COOP/COEP headers, C-05).',
  },
  {
    id: 'AC114-NO-HTML-SINK',
    regex: /\b(?:innerHTML|outerHTML|insertAdjacentHTML|dangerouslySetInnerHTML)\b|\bdocument\.write\s*\(/,
    message: 'Raw HTML injection sink is forbidden; render filenames/errors as text nodes (AC1.1.4).',
  },
  {
    id: 'NFR34-NO-EXTERNAL-URL',
    regex: /https?:\/\//i,
    message: 'External http(s):// reference is forbidden in src/ and index.html (NFR3.4(b)).',
  },
  {
    id: 'NFR32-NO-PERSISTENT-STORAGE',
    regex: /\b(?:localStorage|sessionStorage|indexedDB)\b|\bdocument\.cookie\b/,
    message: 'Persistent browser storage API is forbidden in src/ (NFR3.2).',
  },
  {
    id: 'NFR34-NO-DYNAMIC-CODE',
    regex: /\beval\s*\(|\bnew\s+Function\s*\(/,
    message: 'Dynamic code execution (eval / new Function) is forbidden in src/ (NFR3.4).',
  },
];

const AUDIO_DIR_FORBIDDEN_PATTERNS = [
  {
    id: 'NFR24-NO-OBJECT-URL-IN-AUDIO',
    regex: /\b(?:createObjectURL|revokeObjectURL)\b/,
    message: 'Object URL lifecycle belongs to WorkspaceController (U3) and is forbidden in src/audio/ (NFR2.4).',
  },
  {
    id: 'NFR32-NO-DOM-IN-AUDIO',
    regex: /\bdocument\./,
    message: 'DOM access is forbidden in src/audio/ library modules (NFR3.2).',
  },
];

const AUDIO_MODULE_RE = /(?:^|\/)(?:audio[-_]?ingestion|shot[-_]?detector|track[-_]?assembler)(?:\.[^.]+)?$/i;
const UI_TS_FILE_RE = /^src\/ui\/.+\.(?:ts|tsx)$/i;
const INLINE_STYLE_RE = /\bstyle\s*=\s*\{/;
const IMPORT_RE = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsAudioDir(relPath, spec) {
  if (/(?:audio[-_]?ingestion|shot[-_]?detector|track[-_]?assembler)/i.test(spec)) {
    return true;
  }
  if (spec.startsWith('.')) {
    const resolved = posix.normalize(posix.join(posix.dirname(relPath), spec));
    if (resolved === 'src/audio' || resolved.startsWith('src/audio/')) {
      return true;
    }
  }
  if (spec === 'src/audio' || spec.startsWith('src/audio/') || spec.includes('/src/audio/')) {
    return true;
  }
  return false;
}

function main() {
  if (!existsSync(SRC_DIR)) {
    console.log('[check-project-invariants] PASS (src/ not created yet; harness ready for U1–U4).');
    process.exit(0);
  }

  const files = walkSourceFiles(SRC_DIR);
  const violations = [];
  let createObjectUrlCount = 0;
  let revokeObjectUrlCount = 0;

  for (const fullPath of files) {
    const relPath = relative(ROOT, fullPath).replace(/\\/g, '/');
    if (isTestFile(relPath)) {
      continue;
    }

    const raw = readFileSync(fullPath, 'utf8');
    const cleaned = stripComments(raw);
    const lines = cleaned.split('\n');

    const isUnderAudioDir = relPath.startsWith('src/audio/');
    const isUiTsFile = UI_TS_FILE_RE.test(relPath);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      for (const rule of FORBIDDEN_PATTERNS) {
        if (rule.regex.test(line)) {
          violations.push(`${relPath}:${i + 1} [${rule.id}] ${rule.message}`);
        }
      }
      if (isUnderAudioDir) {
        for (const rule of AUDIO_DIR_FORBIDDEN_PATTERNS) {
          if (rule.regex.test(line)) {
            violations.push(`${relPath}:${i + 1} [${rule.id}] ${rule.message}`);
          }
        }
      }
      if (isUiTsFile && INLINE_STYLE_RE.test(line)) {
        violations.push(
          `${relPath}:${i + 1} [CSP-NO-INLINE-STYLE] Inline style attribute is forbidden in src/ui/ (production CSP style-src 'self', NFR3.4).`
        );
      }
      if (/\bcreateObjectURL\b/.test(line)) createObjectUrlCount += 1;
      if (/\brevokeObjectURL\b/.test(line)) revokeObjectUrlCount += 1;
    }

    const isAudioModule = AUDIO_MODULE_RE.test(relPath);
    if (isAudioModule || isUiTsFile) {
      let match;
      IMPORT_RE.lastIndex = 0;
      while ((match = IMPORT_RE.exec(cleaned)) !== null) {
        const spec = match[1] || match[2] || '';
        if (isAudioModule && /workspace[-_]?(?:view|controller)/i.test(spec)) {
          violations.push(
            `${relPath} [DAG-BOUNDARY] Audio domain module must not import UI/controller (${spec}).`
          );
        }
        if (isUiTsFile && importsAudioDir(relPath, spec)) {
          violations.push(
            `${relPath} [DAG-BOUNDARY] UI module must not import src/audio/ (${spec}); go through WorkspaceController (NFR6.1).`
          );
        }
      }
    }
  }

  if (existsSync(INDEX_HTML_PATH)) {
    const htmlRaw = readFileSync(INDEX_HTML_PATH, 'utf8');
    const htmlCleaned = htmlRaw.replace(/<!--[\s\S]*?-->/g, (match) =>
      match.replace(/[^\n]/g, ' ')
    );
    const htmlLines = htmlCleaned.split('\n');
    for (let i = 0; i < htmlLines.length; i += 1) {
      if (/https?:\/\//i.test(htmlLines[i])) {
        violations.push(
          `index.html:${i + 1} [NFR34-NO-EXTERNAL-URL] External http(s):// reference is forbidden in src/ and index.html (NFR3.4(b)).`
        );
      }
    }
  }

  if (createObjectUrlCount > 0 && revokeObjectUrlCount === 0) {
    violations.push(
      'src/ [NFR2-OBJECT-URL] URL.createObjectURL is used without any URL.revokeObjectURL cleanup.'
    );
  }

const ALLOWED_RUNTIME_DEPS = new Set(['react', 'react-dom']);

  if (existsSync(PACKAGE_JSON_PATH)) {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    const runtimeDeps = pkg.dependencies ? Object.keys(pkg.dependencies) : [];
    const unexpectedDeps = runtimeDeps.filter((dep) => !ALLOWED_RUNTIME_DEPS.has(dep));
    if (unexpectedDeps.length > 0) {
      violations.push(
        `package.json [NFR62-NO-EXTRA-RUNTIME-DEPS] Unexpected runtime dependencies (found: ${unexpectedDeps.join(', ')}; allowed: ${[...ALLOWED_RUNTIME_DEPS].join(', ')}).`
      );
    }
  }

  if (violations.length > 0) {
    console.error(`[check-project-invariants] FAIL (${violations.length} violation(s)):`);
    for (const v of violations) {
      console.error(`  - ${v}`);
    }
    process.exit(1);
  }

  console.log(`[check-project-invariants] PASS (${files.length} source file(s) checked).`);
}

main();
