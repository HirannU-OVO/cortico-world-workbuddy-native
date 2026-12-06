const PERSONAL_PATH_RE = new RegExp('(?:D:|C:)[\\\\/]+(?:Tools|Users[\\\\/]+([A-Za-z0-9._-]+))', 'gi');
const LEAK_TERMS_RE = /\u9c7c\u9c7c|\u7fbd\u7fbd|QQbot|workbuddy-world-research|aechoa|Administrator|before-fixes|127\.0\.0\.1:17788/gi;
const CN_MOBILE_RE = /(?:(?:\+?86)[\s-]?)?(?<!\d)(1[3-9]\d)[\s-]?(\d{4})[\s-]?(\d{4})(?!\d)/g;
const MASKED_MOBILE_RE = /(?<!\d)1[3-9]\d\*{4}\d{4}(?!\d)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

function normalizeForScan(text) {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
}

export function scanDeliverable(name, text) {
  const problems = [];
  const normalized = normalizeForScan(text);
  if (/\beyJ[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{16,}\b/.test(normalized)) {
    problems.push(name + ': JWT-shaped credential');
  }
  for (const match of normalized.matchAll(/['"]?(?:accessToken|refreshToken)['"]?\s*[:=]\s*['"]([^'"\r\n]+)['"]/g)) {
    if (!match[1].startsWith('fixture-') && !['string', ''].includes(match[1])) {
      problems.push(name + ': non-fixture literal token');
    }
  }
  if (name !== 'scripts/scan-deliverables.mjs') {
    for (const match of normalized.matchAll(PERSONAL_PATH_RE)) {
      const user = match[1];
      const synthetic = name === 'tests/at-rest.test.mjs' && (user === 'Test' || user === 'u');
      if (!synthetic) problems.push(name + ': hardcoded personal path');
    }
    if (LEAK_TERMS_RE.test(normalized)) {
      problems.push(name + ': personal or internal development identifier');
    }
    LEAK_TERMS_RE.lastIndex = 0;
    for (const match of normalized.matchAll(CN_MOBILE_RE)) {
      const digits = match[1] + match[2] + match[3];
      if (!digits.endsWith('00000000')) problems.push(name + ': mobile-number-shaped literal');
    }
    if (MASKED_MOBILE_RE.test(normalized)) {
      problems.push(name + ': masked mobile-number literal');
    }
    MASKED_MOBILE_RE.lastIndex = 0;
    for (const match of normalized.matchAll(EMAIL_RE)) {
      const domain = match[1].toLowerCase();
      if (!['example.com', 'example.org', 'users.noreply.github.com', 'copilot.tencent.com'].includes(domain)) {
        problems.push(name + ': non-placeholder email address');
      }
    }
  }
  if (/^(?:src\/|dist\/main\/)/.test(name) && /\.(?:[cm]?js)$/.test(name) && !/^src\/webui\//.test(name)) {
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !/^\s*\/\//.test(line)).join('\n');
    const allowExecFile = name === 'src/at-rest.js' || name === 'dist/main/at-rest.js';
    const forbidden = allowExecFile
      ? /\b(?:spawn|spawnSync|fork|execSync|createServer|listen)\s*\(/
      : /\b(?:spawn|spawnSync|fork|execFile|execFileSync|execSync|createServer|listen)\s*\(/;
    if (forbidden.test(code)) problems.push(name + ': process/server call in native package');
    if (/from\s+['"](?:@deepseek|dsh-|cortico-world-workbuddy['"])/.test(code)) {
      problems.push(name + ': forbidden runtime dependency');
    }
  }
  if (name === 'dist/webui.js' || name === 'provider-package/dist/webui.js' || /^src\/webui\/.*\.js$/.test(name)) {
    if (/from\s+['"]cortico\//.test(text)) problems.push(name + ': forbidden runtime cortico import in WebUI');
    if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(text)) problems.push(name + ': forbidden dynamic code eval in WebUI');
    if (/<script\b|<img\b/i.test(text)) problems.push(name + ': forbidden script/img tag in WebUI');
  }
  return problems;
}
