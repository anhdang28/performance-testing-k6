import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const IGNORED_DIRS = new Set(['node_modules', '.git', 'reports']);
const TEXT_EXTENSIONS = new Set(['.md', '.js', '.mjs', '.json', '.yml', '.yaml', '.svg']);

const REQUIRED_K6_SCRIPTS = [
  'k6/smoke.js',
  'k6/load.js',
  'k6/stress.js',
  'k6/spike.js',
  'k6/soak.js',
  'k6/multi-scenario.js',
];

const REQUIRED_K6_DATA_FILES = [
  'k6/data/users.json',
  'k6/data/skus.json',
];

function decodeList(encodedItems) {
  return encodedItems.map((b64) => Buffer.from(b64, 'base64').toString('utf8'));
}

// Encoded patterns so prohibited phrases & proprietary tokens never appear verbatim in source
const FORBIDDEN_PATTERNS = [
  ...decodeList([
    'UHVyZSBKUw==',
    'UHVyZSBKYXZhU2NyaXB0',
    'UHVyZSBOb2RlLmpz',
    'dGh14bqnbiBOb2RlLmpz',
  ]).map((phrase) => ({
    label: 'forbidden phrase',
    regex: new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
  })),
  ...decodeList([
    'L1VzZXJzL2Fubmll',
    'YWltaWNh',
    'aW5maW5h',
    'bmV3LWtpcm8=',
    'aHV1dHJp',
    'bGFya3N1aXRl',
  ]).map((token) => ({
    label: 'private/proprietary leakage',
    regex: new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'),
  })),
  {
    label: 'private/proprietary leakage',
    regex: new RegExp(`\\b${Buffer.from('UFZJ', 'base64').toString('utf8')}\\b`),
  },
];

function collectFiles(dirPath, collected = []) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collectFiles(fullPath, collected);
    } else if (entry.isFile()) {
      collected.push(fullPath);
    }
  }
  return collected;
}

function rel(filePath) {
  return path.relative(REPO_ROOT, filePath);
}

function validateMarkdownFile(filePath, content, errors) {
  const lines = content.split(/\r?\n/);
  const relativeFile = rel(filePath);

  let inFence = false;
  let fenceMarker = '';
  let fenceLang = '';
  let fenceStartLine = 0;

  let prevBlockWasAlert = false;
  let inAlertBlock = false;
  let sawContentSinceAlert = true;

  const mermaidBlocks = [];
  let currentMermaid = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;

    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2].trim();

      if (!inFence) {
        inFence = true;
        fenceMarker = marker[0];
        fenceLang = info.split(/\s+/)[0]?.toLowerCase() || '';
        fenceStartLine = lineNum;
        if (fenceLang === 'mermaid') {
          currentMermaid = { startLine: lineNum, lines: [] };
        }
        inAlertBlock = false;
        prevBlockWasAlert = false;
        sawContentSinceAlert = true;
      } else if (marker[0] === fenceMarker && marker.length >= 3 && info === '') {
        inFence = false;
        if (currentMermaid) {
          mermaidBlocks.push(currentMermaid);
          currentMermaid = null;
        }
        fenceMarker = '';
        fenceLang = '';
      }
      continue;
    }

    if (inFence) {
      if (currentMermaid) {
        currentMermaid.lines.push({ lineNum, text: line });
      }
      continue;
    }

    // Check nested alerts
    if (/^\s*>\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/.test(line)) {
      errors.push(`${relativeFile}:${lineNum} — Nested GitHub Alert is not allowed.`);
    }

    // Check consecutive alerts
    const alertStart = /^\s*>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/.test(line);
    if (alertStart) {
      if (inAlertBlock || (prevBlockWasAlert && !sawContentSinceAlert)) {
        errors.push(`${relativeFile}:${lineNum} — Consecutive GitHub Alerts detected.`);
      }
      inAlertBlock = true;
      prevBlockWasAlert = true;
      sawContentSinceAlert = false;
    } else if (/^\s*>/.test(line)) {
      if (!inAlertBlock) {
        sawContentSinceAlert = true;
      }
    } else if (line.trim() === '') {
      if (inAlertBlock) {
        inAlertBlock = false;
      }
    } else {
      inAlertBlock = false;
      prevBlockWasAlert = false;
      sawContentSinceAlert = true;
    }

    // Validate relative markdown links outside code blocks (skip inline code spans)
    const strippedInlineCode = line.replace(/`[^`]*`/g, '');
    const linkRegex = /!?\[[^\]]*\]\(([^)]+)\)/g;
    let match;
    while ((match = linkRegex.exec(strippedInlineCode)) !== null) {
      const rawTarget = match[1].trim().split(/\s+/)[0];
      if (
        !rawTarget ||
        rawTarget.startsWith('#') ||
        rawTarget.startsWith('http://') ||
        rawTarget.startsWith('https://') ||
        rawTarget.startsWith('mailto:')
      ) {
        continue;
      }
      const targetWithoutAnchor = rawTarget.split('#')[0];
      if (!targetWithoutAnchor) {
        continue;
      }
      const resolved = path.resolve(path.dirname(filePath), targetWithoutAnchor);
      if (!fs.existsSync(resolved)) {
        errors.push(
          `${relativeFile}:${lineNum} — Broken relative link "${rawTarget}" (resolved: ${rel(resolved)}).`,
        );
      }
    }
  }

  if (inFence) {
    errors.push(`${relativeFile}:${fenceStartLine} — Unclosed fenced code block.`);
  }

  // Mermaid hygiene checks
  for (const block of mermaidBlocks) {
    let diagramType = '';
    for (const { lineNum, text } of block.lines) {
      const trimmed = text.trim();
      if (!trimmed || trimmed.startsWith('%%')) {
        continue;
      }
      if (!diagramType) {
        diagramType = trimmed.split(/\s+/)[0];
      }

      if (/<\/?(br|b|i|u|em|strong|span|div|p|a|font|sub|sup|code)\b[^>]*>/i.test(trimmed)) {
        errors.push(`${relativeFile}:${lineNum} — HTML tag found inside Mermaid diagram.`);
      }

      if (diagramType === 'flowchart' || diagramType === 'graph') {
        if (/^(subgraph|end|direction|style|classDef|class|linkStyle)\b/.test(trimmed)) {
          continue;
        }
        const squareNodeRegex = /\b[A-Za-z0-9_]+\[([^"\[\]\(\)][^\[\]]*)\]/g;
        let m;
        while ((m = squareNodeRegex.exec(trimmed)) !== null) {
          if (/[():/]/.test(m[1])) {
            errors.push(
              `${relativeFile}:${lineNum} — Unquoted Mermaid node label with special characters: [${m[1]}]`,
            );
          }
        }
        const diamondNodeRegex = /\b[A-Za-z0-9_]+\{([^"\{\}][^\{\}]*)\}/g;
        while ((m = diamondNodeRegex.exec(trimmed)) !== null) {
          if (/[():/]/.test(m[1])) {
            errors.push(
              `${relativeFile}:${lineNum} — Unquoted Mermaid decision label with special characters: {${m[1]}}`,
            );
          }
        }
      }
    }
  }
}

function validateK6Scripts(errors) {
  for (const scriptRel of REQUIRED_K6_SCRIPTS) {
    const fullPath = path.join(REPO_ROOT, scriptRel);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing required k6 script: ${scriptRel}`);
      continue;
    }

    const content = fs.readFileSync(fullPath, 'utf8');
    if (!/export\s+const\s+options\s*=/.test(content)) {
      errors.push(`${scriptRel} — Missing "export const options".`);
    }
    if (!/thresholds\s*:/.test(content)) {
      errors.push(`${scriptRel} — Missing "thresholds" block.`);
    }
    if (!/http_req_duration/.test(content)) {
      errors.push(`${scriptRel} — Missing "http_req_duration" threshold.`);
    }
    if (!/http_req_failed/.test(content)) {
      errors.push(`${scriptRel} — Missing "http_req_failed" threshold.`);
    }
    if (!/export\s+default\s+function/.test(content)) {
      errors.push(`${scriptRel} — Missing "export default function".`);
    }
    if (scriptRel === 'k6/soak.js' && !/constant-arrival-rate/.test(content)) {
      errors.push(`${scriptRel} — Must use open-workload executor "constant-arrival-rate".`);
    }
    if (scriptRel === 'k6/multi-scenario.js') {
      if (!/scenarios\s*:/.test(content)) {
        errors.push(`${scriptRel} — Missing "scenarios" block.`);
      }
      if (!/export\s+function\s+setup\s*\(/.test(content)) {
        errors.push(`${scriptRel} — Missing "export function setup()".`);
      }
      if (!/export\s+function\s+teardown\s*\(/.test(content)) {
        errors.push(`${scriptRel} — Missing "export function teardown()".`);
      }
      if (!/http_req_duration\{endpoint:checkout\}/.test(content)) {
        errors.push(`${scriptRel} — Missing per-endpoint checkout threshold.`);
      }
    }
  }
}

function validateK6DataFiles(errors) {
  for (const dataRel of REQUIRED_K6_DATA_FILES) {
    const fullPath = path.join(REPO_ROOT, dataRel);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing required k6 data file: ${dataRel}`);
      continue;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
      if (!Array.isArray(parsed) || parsed.length === 0) {
        errors.push(`${dataRel} — Must be a non-empty JSON array.`);
      }
    } catch (err) {
      errors.push(`${dataRel} — Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

function validateHygieneAndLeakage(filePath, content, errors) {
  const relativeFile = rel(filePath);
  for (const { label, regex } of FORBIDDEN_PATTERNS) {
    if (regex.test(content)) {
      errors.push(`${relativeFile} — Detected ${label}.`);
    }
  }
}

function validateSvgHygiene(filePath, content, errors) {
  const relativeFile = rel(filePath);
  const trimmed = content.trim();
  if (!trimmed.startsWith('<svg') || !trimmed.endsWith('</svg>')) {
    errors.push(`${relativeFile} — SVG file must start with <svg and end with </svg>.`);
  }
  if (/<script\b/i.test(trimmed)) {
    errors.push(`${relativeFile} — Embedded <script> tag detected inside SVG.`);
  }
}

function main() {
  const allFiles = collectFiles(REPO_ROOT);
  const errors = [];

  let markdownCount = 0;
  let svgCount = 0;
  let scannedTextCount = 0;

  for (const filePath of allFiles) {
    const ext = path.extname(filePath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) {
      continue;
    }

    const content = fs.readFileSync(filePath, 'utf8');
    scannedTextCount += 1;
    validateHygieneAndLeakage(filePath, content, errors);

    if (ext === '.md') {
      markdownCount += 1;
      validateMarkdownFile(filePath, content, errors);
    } else if (ext === '.svg') {
      svgCount += 1;
      validateSvgHygiene(filePath, content, errors);
    }
  }

  validateK6Scripts(errors);
  validateK6DataFiles(errors);

  if (errors.length > 0) {
    console.error(`[verify] FAILED with ${errors.length} issue(s):`);
    for (const issue of errors) {
      console.error(`  - ${issue}`);
    }
    process.exit(1);
  }

  console.log(
    `[verify] PASS — Checked ${scannedTextCount} text files (${markdownCount} Markdown docs, ${svgCount} SVG maps), ${REQUIRED_K6_SCRIPTS.length} k6 scripts, and ${REQUIRED_K6_DATA_FILES.length} k6 data files with 0 issues.`,
  );
}

main();
