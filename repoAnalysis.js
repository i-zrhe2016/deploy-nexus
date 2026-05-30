const fs = require("fs/promises");
const path = require("path");

const MAX_WALKED_FILES = 400;
const MAX_CONTEXT_FILES = 10;
const MAX_TEXT_FILE_SIZE_BYTES = 256 * 1024;
const MAX_SNIPPET_CHARS = 2800;
const COMMON_ENV_EXCLUSIONS = new Set([
  "CI",
  "HOME",
  "HOSTNAME",
  "LANG",
  "LOGNAME",
  "PATH",
  "PWD",
  "SHELL",
  "SHLVL",
  "TERM",
  "TMPDIR",
  "USER"
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".cjs",
  ".conf",
  ".cs",
  ".env",
  ".go",
  ".gradle",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".kt",
  ".kts",
  ".md",
  ".mjs",
  ".php",
  ".properties",
  ".py",
  ".rb",
  ".rs",
  ".scala",
  ".sh",
  ".sql",
  ".swift",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".yaml",
  ".yml",
  ".zsh"
]);
const PRIORITY_FILE_NAMES = new Set([
  "compose.yml",
  "compose.yaml",
  "docker-compose.yml",
  "docker-compose.yaml",
  "dockerfile",
  "package.json",
  "pnpm-workspace.yaml",
  "pom.xml",
  "pyproject.toml",
  "readme",
  "readme.md",
  "requirements.txt"
]);
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".idea",
  ".next",
  ".nuxt",
  ".turbo",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor"
]);
const GENERAL_ENV_SIGNAL_REGEX = /process\.env\.|process\.env\[|import\.meta\.env\.|System\.getenv\(|os\.getenv\(|getenv\(|^\s*(?:export\s+)?[A-Z_][A-Z0-9_]*=/m;
const TEMPLATE_ENV_SIGNAL_REGEX = /\$\{[A-Z_][A-Z0-9_]*(?:(:-|-)[^}]*)?\}/;

function normalizeText(value) {
  return String(value || "").trim();
}

function looksLikeEnvTemplateFile(fileName) {
  const lowerName = String(fileName || "").toLowerCase();
  return (
    lowerName.startsWith(".env") ||
    lowerName.endsWith(".env") ||
    lowerName.endsWith(".env.example") ||
    lowerName.endsWith(".env.sample") ||
    lowerName.endsWith(".env.template") ||
    lowerName.endsWith(".env.production")
  );
}

function isRelevantShellFile(relativePath) {
  const baseName = path.basename(relativePath).toLowerCase();
  return /(entrypoint|start|run|boot|launch)/.test(baseName);
}

function isLikelyTextFile(relativePath) {
  const baseName = path.basename(relativePath);
  const extension = path.extname(baseName).toLowerCase();
  if ((extension === ".sh" || extension === ".zsh") && !isRelevantShellFile(relativePath)) {
    return false;
  }
  if (TEXT_FILE_EXTENSIONS.has(extension)) {
    return true;
  }

  const lowerName = baseName.toLowerCase();
  return PRIORITY_FILE_NAMES.has(lowerName) || looksLikeEnvTemplateFile(lowerName);
}

function isPriorityContextFile(relativePath) {
  const baseName = path.basename(relativePath).toLowerCase();
  if (PRIORITY_FILE_NAMES.has(baseName) || looksLikeEnvTemplateFile(baseName)) {
    return true;
  }

  return baseName.startsWith("readme");
}

function allowsTemplateEnvInterpolation(relativePath) {
  const lowerPath = String(relativePath || "").toLowerCase();
  return (
    looksLikeEnvTemplateFile(path.basename(lowerPath)) ||
    lowerPath.endsWith(".md") ||
    lowerPath.endsWith(".txt") ||
    lowerPath.endsWith("compose.yml") ||
    lowerPath.endsWith("compose.yaml") ||
    lowerPath.endsWith("docker-compose.yml") ||
    lowerPath.endsWith("docker-compose.yaml") ||
    lowerPath.endsWith("dockerfile")
  );
}

function collectFromRegex(text, regex, onMatch) {
  regex.lastIndex = 0;
  let match = regex.exec(text);
  while (match) {
    onMatch(match);
    match = regex.exec(text);
  }
}

function hasEnvSignal(text, relativePath) {
  if (GENERAL_ENV_SIGNAL_REGEX.test(text)) {
    return true;
  }

  return allowsTemplateEnvInterpolation(relativePath) && TEMPLATE_ENV_SIGNAL_REGEX.test(text);
}

function inferSuggestedValue(key, candidates = []) {
  for (const value of candidates) {
    if (value === "") {
      return "";
    }

    const normalized = normalizeText(value);
    if (normalized) {
      return normalized;
    }
  }

  if (/(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE|API_KEY|ACCESS_KEY|CLIENT_SECRET|SIGNING_KEY|WEBHOOK)/.test(key)) {
    return "";
  }
  if (key === "NODE_ENV") {
    return "production";
  }
  if (key === "HOST") {
    return "0.0.0.0";
  }
  if (key === "PORT") {
    return "3000";
  }
  if (/(_PORT|PORT_)$/.test(key)) {
    return "3000";
  }
  if (/(BASE_URL|APP_URL|PUBLIC_URL|SITE_URL|NEXTAUTH_URL|ORIGIN|CALLBACK_URL|REDIRECT_URL)/.test(key)) {
    return "https://your-domain.example.com";
  }
  if (/DATABASE_URL/.test(key)) {
    return "postgres://user:password@db:5432/app";
  }
  if (/REDIS_URL/.test(key)) {
    return "redis://redis:6379";
  }
  if (/MONGO_URL|MONGODB_URI/.test(key)) {
    return "mongodb://mongo:27017/app";
  }
  if (/OPENAI_API_BASE|OPENAI_BASE_URL/.test(key)) {
    return "https://api.openai.com/v1";
  }
  if (/OPENAI_API_KEY/.test(key)) {
    return "";
  }
  if (/(API_BASE_URL|API_URL)/.test(key)) {
    return "https://api.example.com";
  }
  if (/(USERNAME|USER_NAME|ADMIN_USER|ADMIN_USERNAME)/.test(key)) {
    return "admin";
  }
  if (/(EMAIL|MAIL)/.test(key)) {
    return "admin@example.com";
  }

  return "";
}

function createCandidateCollector() {
  const map = new Map();

  function upsertCandidate(key, relativePath, reason, explicitValue) {
    const normalizedKey = normalizeText(key).toUpperCase();
    if (!normalizedKey || COMMON_ENV_EXCLUSIONS.has(normalizedKey) || !/^[A-Z_][A-Z0-9_]*$/.test(normalizedKey)) {
      return;
    }

    const current = map.get(normalizedKey) || {
      key: normalizedKey,
      sourceHints: new Set(),
      reasons: [],
      explicitValues: []
    };
    current.sourceHints.add(relativePath);
    if (reason && current.reasons.length < 4 && !current.reasons.includes(reason)) {
      current.reasons.push(reason);
    }
    if (explicitValue !== undefined && current.explicitValues.length < 6) {
      current.explicitValues.push(String(explicitValue));
    }
    map.set(normalizedKey, current);
  }

  function finalize() {
    return [...map.values()].map((entry) => ({
      key: entry.key,
      suggestedValue: inferSuggestedValue(entry.key, entry.explicitValues),
      required: !entry.explicitValues.some((value) => value !== ""),
      reason: entry.reasons[0] || "在仓库配置中发现该变量引用。",
      sourceHints: [...entry.sourceHints].sort((left, right) => left.localeCompare(right, "en"))
    }));
  }

  return {
    upsertCandidate,
    finalize
  };
}

function parseEnvAssignments(text, relativePath, collector) {
  if (!allowsTemplateEnvInterpolation(relativePath)) {
    return;
  }

  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }

    const normalizedLine = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trimStart() : trimmed;
    const equalIndex = normalizedLine.indexOf("=");
    if (equalIndex <= 0) {
      continue;
    }

    const key = normalizedLine.slice(0, equalIndex).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) {
      continue;
    }
    const value = normalizedLine.slice(equalIndex + 1).trim().replace(/^['"]|['"]$/g, "");
    collector.upsertCandidate(key, relativePath, `在 ${relativePath} 的变量样例中出现。`, value);
  }
}

function extractEnvCandidatesFromText(text, relativePath, collector) {
  const sourceLabel = relativePath || "unknown";

  parseEnvAssignments(text, sourceLabel, collector);

  if (allowsTemplateEnvInterpolation(sourceLabel)) {
    collectFromRegex(text, /\$\{([A-Z_][A-Z0-9_]*)(?:(:-|-)([^}]*))?\}/g, (match) => {
      const [, key, operator, defaultValue] = match;
      const explicitValue = operator ? String(defaultValue || "").trim().replace(/^['"]|['"]$/g, "") : undefined;
      collector.upsertCandidate(key, sourceLabel, `在 ${sourceLabel} 的 Compose 或模板变量中引用。`, explicitValue);
    });
  }

  collectFromRegex(text, /process\.env\.([A-Z_][A-Z0-9_]*)/g, (match) => {
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的 Node.js 代码中读取。`);
  });

  collectFromRegex(text, /process\.env\[['"]([A-Z_][A-Z0-9_]*)['"]\]/g, (match) => {
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的 Node.js 代码中读取。`);
  });

  collectFromRegex(text, /import\.meta\.env\.([A-Z_][A-Z0-9_]*)/g, (match) => {
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的前端构建代码中读取。`);
  });

  collectFromRegex(text, /(?:System\.getenv|os\.getenv|getenv|env)\(\s*["']([A-Z_][A-Z0-9_]*)["']\s*\)/g, (match) => {
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的应用代码中读取。`);
  });

  collectFromRegex(text, /@Value\(\s*["']\$\{([A-Z_][A-Z0-9_]*)(?::[^}]*)?\}["']\s*\)/g, (match) => {
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的应用配置中注入。`);
  });

  collectFromRegex(text, /^\s*ARG\s+([A-Z_][A-Z0-9_]*)\b/gm, (match) => {
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的 Docker 构建参数中声明。`);
  });

  collectFromRegex(text, /^\s*ENV\s+([A-Z_][A-Z0-9_]*)=(.*)$/gm, (match) => {
    const value = String(match[2] || "").trim().replace(/^['"]|['"]$/g, "");
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的 Docker 环境变量中声明。`, value);
  });

  collectFromRegex(text, /^\s*-\s*([A-Z_][A-Z0-9_]*)=(.*)$/gm, (match) => {
    const value = String(match[2] || "").trim().replace(/^['"]|['"]$/g, "");
    collector.upsertCandidate(match[1], sourceLabel, `在 ${sourceLabel} 的环境变量列表中声明。`, value);
  });
}

function buildSnippet(text) {
  const normalized = String(text || "").replace(/\r\n?/g, "\n");
  const matchIndex = normalized.search(GENERAL_ENV_SIGNAL_REGEX);
  const snippetStart = matchIndex > 1200 ? Math.max(0, matchIndex - 500) : 0;
  const snippet = normalized.slice(snippetStart, snippetStart + MAX_SNIPPET_CHARS);

  if (snippet.length >= normalized.length) {
    return snippet;
  }

  return `${snippet}\n...`;
}

async function walkCandidateFiles(rootDir, currentDir = "", collected = []) {
  if (collected.length >= MAX_WALKED_FILES) {
    return collected;
  }

  const directory = path.join(rootDir, currentDir);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name, "en"));

  for (const entry of entries) {
    if (collected.length >= MAX_WALKED_FILES) {
      break;
    }

    const relativePath = currentDir ? path.join(currentDir, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.has(entry.name) || entry.name.startsWith(".cache")) {
        continue;
      }
      await walkCandidateFiles(rootDir, relativePath, collected);
      continue;
    }

    if (entry.isFile() && isLikelyTextFile(relativePath)) {
      collected.push(relativePath);
    }
  }

  return collected;
}

async function collectRepoAnalysisContext(rootDir) {
  const files = await walkCandidateFiles(rootDir);
  const collector = createCandidateCollector();
  const inspectedFiles = [];
  const contextEntries = [];

  for (const relativePath of files) {
    const absolutePath = path.join(rootDir, relativePath);
    const stat = await fs.stat(absolutePath);
    if (stat.size > MAX_TEXT_FILE_SIZE_BYTES) {
      continue;
    }

    const content = await fs.readFile(absolutePath, "utf8");
    const hasSignal = hasEnvSignal(content, relativePath);
    const priority = isPriorityContextFile(relativePath);

    if (!priority && !hasSignal) {
      continue;
    }

    inspectedFiles.push(relativePath);
    extractEnvCandidatesFromText(content, relativePath, collector);

    if (contextEntries.length < MAX_CONTEXT_FILES) {
      contextEntries.push({
        path: relativePath,
        priority,
        hasSignal,
        excerpt: buildSnippet(content)
      });
    }
  }

  const envCandidates = collector.finalize();
  const sourceFiles = inspectedFiles.slice(0, 24);

  return {
    envCandidates,
    filesWalked: files.length,
    sourceFiles,
    contextEntries: contextEntries
      .sort((left, right) => {
        if (left.priority !== right.priority) {
          return left.priority ? -1 : 1;
        }
        if (left.hasSignal !== right.hasSignal) {
          return left.hasSignal ? -1 : 1;
        }
        return left.path.localeCompare(right.path, "en");
      })
      .slice(0, MAX_CONTEXT_FILES)
  };
}

function buildEnvText(variables) {
  return `${variables.map((entry) => `${entry.key}=${entry.suggestedValue || ""}`).join("\n")}\n`;
}

function buildHeuristicAnalysis(context, warningMessage = "") {
  const variables = context.envCandidates.slice(0, 20);
  const warnings = [];
  if (warningMessage) {
    warnings.push(warningMessage);
  }
  if (variables.length === 0) {
    warnings.push("未从仓库中提取到明确的环境变量，请结合 README 或 Docker Compose 配置人工补充。");
  }

  return {
    mode: "heuristic",
    summary:
      variables.length > 0
        ? `已从 ${context.sourceFiles.length} 个相关文件中提取 ${variables.length} 个候选环境变量。`
        : "未识别到明确的环境变量，当前只返回规则扫描结果。",
    envText: variables.length > 0 ? buildEnvText(variables) : "",
    variables,
    notes: [
      "当前结果来自仓库规则扫描；如已配置 AI，可在同一接口上返回更细的部署建议。"
    ],
    warnings,
    sourceFiles: context.sourceFiles
  };
}

function buildPrompt(repoUrl, branch, context) {
  const compactCandidates = context.envCandidates.slice(0, 40).map((entry) => ({
    key: entry.key,
    suggestedValue: entry.suggestedValue,
    reason: entry.reason,
    sourceHints: entry.sourceHints
  }));

  const snippets = context.contextEntries.map((entry) => ({
    path: entry.path,
    excerpt: entry.excerpt
  }));

  return [
    `Repository: ${repoUrl}`,
    `Branch: ${branch}`,
    "You are analyzing a GitHub repository for container deployment.",
    "Return strict JSON only with keys: summary, envText, variables, notes, warnings.",
    "Each variables item must include key, suggestedValue, required, reason.",
    "Rules:",
    "- Recommend only variables that are actually referenced or strongly implied by the repository.",
    "- Keep unknown secrets blank, for example API_KEY=.",
    "- For non-secret variables, suggest practical production defaults when reasonable.",
    "- envText must contain only valid .env lines like KEY=value, one per line, no markdown and no comments.",
    "- Do not output more than 20 variables.",
    "- Mention any uncertainty or missing context in warnings.",
    "",
    "Heuristic candidates:",
    JSON.stringify(compactCandidates, null, 2),
    "",
    "Relevant file snippets:",
    JSON.stringify(snippets, null, 2)
  ].join("\n");
}

function extractCompletionText(payload) {
  const message = payload?.choices?.[0]?.message;
  if (!message) {
    return "";
  }

  if (typeof message.content === "string") {
    return message.content;
  }

  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (part && typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }

  return "";
}

function parseJsonLoose(text) {
  const trimmed = normalizeText(text);
  if (!trimmed) {
    throw new Error("AI 返回了空内容。");
  }

  const withoutFence = trimmed.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "");
  return JSON.parse(withoutFence);
}

function finalizeAnalysisVariables(rawVariables, fallbackVariables) {
  const map = new Map();

  for (const variable of Array.isArray(rawVariables) ? rawVariables : []) {
    const key = normalizeText(variable?.key).toUpperCase();
    if (!key || !/^[A-Z_][A-Z0-9_]*$/.test(key)) {
      continue;
    }

    map.set(key, {
      key,
      suggestedValue: String(variable?.suggestedValue ?? "").trim(),
      required: Boolean(variable?.required),
      reason: normalizeText(variable?.reason) || "AI 根据仓库配置给出的推荐值。"
    });
  }

  for (const fallback of fallbackVariables) {
    if (!map.has(fallback.key)) {
      map.set(fallback.key, {
        key: fallback.key,
        suggestedValue: fallback.suggestedValue || "",
        required: Boolean(fallback.required),
        reason: fallback.reason
      });
    }
  }

  return [...map.values()].slice(0, 20);
}

function normalizeAiAnalysisResult(aiResult, context) {
  const fallback = context.envCandidates.slice(0, 20);
  const variables = finalizeAnalysisVariables(aiResult?.variables, fallback);
  const envText = normalizeText(aiResult?.envText) ? `${String(aiResult.envText).replace(/\r\n?/g, "\n").trim()}\n` : buildEnvText(variables);

  return {
    mode: "ai",
    summary: normalizeText(aiResult?.summary) || `AI 已分析仓库，并推荐 ${variables.length} 项环境变量。`,
    envText,
    variables,
    notes: Array.isArray(aiResult?.notes)
      ? aiResult.notes.map((entry) => normalizeText(entry)).filter(Boolean).slice(0, 8)
      : [],
    warnings: Array.isArray(aiResult?.warnings)
      ? aiResult.warnings.map((entry) => normalizeText(entry)).filter(Boolean).slice(0, 8)
      : [],
    sourceFiles: context.sourceFiles
  };
}

async function analyzeWithAi({ repoUrl, branch, context, aiConfig, fetchImpl }) {
  const baseUrl = normalizeText(aiConfig?.baseUrl).replace(/\/+$/g, "");
  const apiKey = normalizeText(aiConfig?.apiKey);
  const model = normalizeText(aiConfig?.model);
  const timeoutMs = Math.max(1000, Number.parseInt(aiConfig?.timeoutMs || "30000", 10) || 30000);

  if (!baseUrl || !apiKey || !model) {
    return buildHeuristicAnalysis(context);
  }

  const response = await (fetchImpl || fetch)(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      response_format: { type: "json_object" },
      messages: [
        {
          role: "developer",
          content: "You infer deployment environment variables from repository configuration and return strict JSON only."
        },
        {
          role: "user",
          content: buildPrompt(repoUrl, branch, context)
        }
      ]
    }),
    signal: AbortSignal.timeout(timeoutMs)
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = normalizeText(payload?.error?.message || payload?.error || response.statusText || "");
    throw new Error(detail || `AI 请求失败，状态码 ${response.status}`);
  }

  const content = extractCompletionText(payload);
  const aiResult = parseJsonLoose(content);
  return normalizeAiAnalysisResult(aiResult, context);
}

async function analyzeRepoConfig({ repoUrl, branch, repoDir, aiConfig, fetchImpl }) {
  const context = await collectRepoAnalysisContext(repoDir);

  try {
    return await analyzeWithAi({ repoUrl, branch, context, aiConfig, fetchImpl });
  } catch (error) {
    const fallback = buildHeuristicAnalysis(context, `AI 分析失败，已退回规则扫描: ${normalizeText(error.message)}`);
    return fallback;
  }
}

module.exports = {
  analyzeRepoConfig,
  buildHeuristicAnalysis,
  collectRepoAnalysisContext,
  normalizeAiAnalysisResult
};
