const express = require("express");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { createHash, createHmac, timingSafeEqual } = require("crypto");
const {
  buildLinkDeckSitePayload,
  choosePrimaryAccessUrl,
  syncLinkDeckSiteRegistration
} = require("./linkDeck");
const { analyzeRepoConfig } = require("./repoAnalysis");

const app = express();
const PORT = process.env.PORT || 666;
const HOST = process.env.HOST || "0.0.0.0";
const WORK_ROOT = path.join(__dirname, "workspaces");
const COMPOSE_FILE_NAMES = ["compose.yml", "compose.yaml", "docker-compose.yml", "docker-compose.yaml"];
const COMPOSE_ENV_PASSTHROUGH_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy"
]);
const COMPOSE_ENV_PASSTHROUGH_PREFIXES = ["DOCKER_", "COMPOSE_"];
const PUBLIC_BASE_URL = String(process.env.PUBLIC_BASE_URL || "").trim();
const PUBLIC_HOST = String(process.env.PUBLIC_HOST || "").trim();
const PUBLIC_IP_CACHE_TTL_MS = 5 * 60 * 1000;
const AUTH_USERNAME = String(process.env.AUTH_USERNAME || "admin").trim() || "admin";
const AUTH_PASSWORD = String(process.env.AUTH_PASSWORD || "");
const AUTH_SESSION_SECRET = String(process.env.AUTH_SESSION_SECRET || AUTH_PASSWORD || "").trim();
const AUTH_SESSION_TTL_MS = Math.max(1, Number(process.env.AUTH_SESSION_TTL_HOURS || 12)) * 60 * 60 * 1000;
const AUTH_COOKIE_NAME = "deploy_nexus_auth";
const AUTH_ENABLED = Boolean(AUTH_PASSWORD);
const LOGIN_PAGE_PATH = path.join(__dirname, "public", "login.html");
const LINK_DECK_BASE_URL = normalizeBaseUrl(process.env.LINK_DECK_BASE_URL || "");
const LINK_DECK_REPO_URL = (() => {
  const configuredRepo = String(process.env.LINK_DECK_REPO_URL || "i-zrhe2016/link-deck").trim();
  if (!configuredRepo) {
    return "";
  }

  try {
    return normalizeRepoUrl(configuredRepo);
  } catch {
    return "";
  }
})();
const LINK_DECK_CATEGORY = String(process.env.LINK_DECK_CATEGORY || "Deploy Nexus").trim() || "Deploy Nexus";
const LINK_DECK_TIMEOUT_MS = Math.max(1000, Number.parseInt(process.env.LINK_DECK_TIMEOUT_MS || "5000", 10) || 5000);
const LINK_DECK_RETRY_COUNT = Math.max(1, Number.parseInt(process.env.LINK_DECK_RETRY_COUNT || "3", 10) || 3);
const AI_ANALYZER_BASE_URL = normalizeBaseUrl(process.env.AI_ANALYZER_BASE_URL || "https://api.openai.com/v1");
const AI_ANALYZER_API_KEY = String(process.env.AI_ANALYZER_API_KEY || "").trim();
const AI_ANALYZER_MODEL = String(process.env.AI_ANALYZER_MODEL || "gpt-4.1-mini").trim() || "gpt-4.1-mini";
const AI_ANALYZER_TIMEOUT_MS = Math.max(
  1000,
  Number.parseInt(process.env.AI_ANALYZER_TIMEOUT_MS || "30000", 10) || 30000
);

const state = {
  repos: [],
  checkInProgress: false,
  logs: []
};

const runtimeCache = {
  publicIp: "",
  publicIpExpiresAt: 0
};

function base64UrlEncode(value) {
  return Buffer.from(String(value || ""), "utf8").toString("base64url");
}

function base64UrlDecode(value) {
  try {
    return Buffer.from(String(value || ""), "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function safeCompareText(left, right) {
  const leftBuffer = Buffer.from(String(left || ""), "utf8");
  const rightBuffer = Buffer.from(String(right || ""), "utf8");
  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

function parseCookies(headerValue) {
  return String(headerValue || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .reduce((cookies, pair) => {
      const index = pair.indexOf("=");
      if (index <= 0) {
        return cookies;
      }

      const key = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      cookies[key] = value;
      return cookies;
    }, {});
}

function addLog(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  state.logs.unshift(line);
  if (state.logs.length > 80) {
    state.logs = state.logs.slice(0, 80);
  }
}

function addRepoLog(repo, message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  repo.logs.unshift(line);
  if (repo.logs.length > 80) {
    repo.logs = repo.logs.slice(0, 80);
  }
  addLog(`${repo.repoUrl} (${repo.branch}) - ${message}`);
}

function getRepoDir(repo) {
  return path.join(WORK_ROOT, repo.id);
}

function buildRepoId(repoUrl, branch) {
  const repoPath = new URL(repoUrl).pathname
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "")
    .replace(/\//g, "-")
    .toLowerCase();
  const safeBranch = String(branch || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "branch";
  const suffix = createHash("sha256")
    .update(`${repoUrl}#${branch}`)
    .digest("hex")
    .slice(0, 12);

  return `${repoPath}-${safeBranch}-${suffix}`;
}

async function fileExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function hasComposeFile(dir) {
  for (const name of COMPOSE_FILE_NAMES) {
    if (await fileExists(path.join(dir, name))) {
      return true;
    }
  }
  return false;
}

function toSingleLine(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseEnvTextEntries(rawEnvText) {
  const env = {};
  const lines = String(rawEnvText || "").replace(/\r\n?/g, "\n").split("\n");

  for (const originalLine of lines) {
    const trimmedLine = originalLine.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) {
      continue;
    }

    const line = trimmedLine.startsWith("export ") ? trimmedLine.slice("export ".length).trimStart() : originalLine;
    const equalIndex = line.indexOf("=");
    if (equalIndex <= 0) {
      continue;
    }

    const key = line.slice(0, equalIndex).trim();
    env[key] = line.slice(equalIndex + 1);
  }

  return env;
}

function buildComposeCommandEnv(repo, cwd) {
  const env = {
    PWD: cwd
  };

  for (const [key, value] of Object.entries(process.env)) {
    if (
      value !== undefined &&
      (COMPOSE_ENV_PASSTHROUGH_KEYS.has(key) || COMPOSE_ENV_PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix)))
    ) {
      env[key] = value;
    }
  }

  // Compose interpolation prefers the process environment over .env files.
  return {
    ...env,
    ...parseEnvTextEntries(repo?.envFileContent)
  };
}

function isIpv4Address(value) {
  const text = String(value || "").trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(text)) {
    return false;
  }

  return text.split(".").every((part) => Number(part) >= 0 && Number(part) <= 255);
}

function isPrivateIpv4Address(value) {
  if (!isIpv4Address(value)) {
    return false;
  }

  const [a, b] = value.split(".").map(Number);
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

function isPublicHostname(value) {
  const host = String(value || "").trim().toLowerCase();
  if (!host) {
    return false;
  }

  if (host === "localhost" || host === "0.0.0.0" || host === "::" || host === "[::]" || host.endsWith(".local")) {
    return false;
  }

  if (isIpv4Address(host)) {
    return !isPrivateIpv4Address(host);
  }

  return true;
}

function parseHostInput(value, protocol = "http") {
  const raw = String(value || "").trim();
  if (!raw) {
    return { hostname: "", port: "" };
  }

  try {
    const parsed = new URL(raw.includes("://") ? raw : `${protocol}://${raw}`);
    return {
      hostname: parsed.hostname || "",
      port: parsed.port || ""
    };
  } catch {
    return { hostname: "", port: "" };
  }
}

function getRequestProtocol(req) {
  const forwarded = String(req.get("x-forwarded-proto") || "")
    .split(",")[0]
    .trim()
    .toLowerCase();
  return forwarded || req.protocol || "http";
}

function getRequestHostInfo(req) {
  const protocol = getRequestProtocol(req);
  const forwardedHost = String(req.get("x-forwarded-host") || "")
    .split(",")[0]
    .trim();
  const hostHeader = forwardedHost || String(req.get("host") || "").trim();
  return parseHostInput(hostHeader, protocol);
}

function getSignedSession(payload) {
  return createHmac("sha256", AUTH_SESSION_SECRET).update(payload).digest("base64url");
}

function buildAuthCookieValue(username) {
  const payload = JSON.stringify({
    u: String(username || ""),
    e: Date.now() + AUTH_SESSION_TTL_MS
  });
  const encodedPayload = base64UrlEncode(payload);
  return `${encodedPayload}.${getSignedSession(encodedPayload)}`;
}

function readAuthSession(req) {
  if (!AUTH_ENABLED || !AUTH_SESSION_SECRET) {
    return null;
  }

  const cookies = parseCookies(req.headers.cookie);
  const token = cookies[AUTH_COOKIE_NAME];
  if (!token) {
    return null;
  }

  const separatorIndex = token.lastIndexOf(".");
  if (separatorIndex <= 0) {
    return null;
  }

  const encodedPayload = token.slice(0, separatorIndex);
  const signature = token.slice(separatorIndex + 1);
  const expectedSignature = getSignedSession(encodedPayload);
  if (!safeCompareText(signature, expectedSignature)) {
    return null;
  }

  try {
    const payload = JSON.parse(base64UrlDecode(encodedPayload));
    if (!payload || typeof payload !== "object") {
      return null;
    }

    if (!payload.u || !payload.e || Number(payload.e) <= Date.now()) {
      return null;
    }

    return {
      username: String(payload.u),
      expiresAt: Number(payload.e)
    };
  } catch {
    return null;
  }
}

function buildCookieAttributes(req, maxAgeMs) {
  const protocol = getRequestProtocol(req);
  return [
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`,
    protocol === "https" ? "Secure" : ""
  ]
    .filter(Boolean)
    .join("; ");
}

function setAuthSessionCookie(res, req, username) {
  const cookieValue = buildAuthCookieValue(username);
  res.setHeader("Set-Cookie", `${AUTH_COOKIE_NAME}=${cookieValue}; ${buildCookieAttributes(req, AUTH_SESSION_TTL_MS)}`);
}

function clearAuthSessionCookie(res, req) {
  res.setHeader("Set-Cookie", `${AUTH_COOKIE_NAME}=; ${buildCookieAttributes(req, 0)}`);
}

function getLoginRedirectTarget(req) {
  const next = String(req.query.next || "").trim();
  if (!next || !next.startsWith("/") || next.startsWith("//")) {
    return "/";
  }

  return next;
}

function sendAuthRequired(req, res) {
  if (req.path.startsWith("/api/")) {
    return res.status(401).json({ error: "请先登录。" });
  }

  const next = encodeURIComponent(req.originalUrl || "/");
  return res.redirect(`/login?next=${next}`);
}

function requireAuth(req, res, next) {
  if (!AUTH_ENABLED) {
    return next();
  }

  if (req.path === "/login" || req.path.startsWith("/api/auth/")) {
    return next();
  }

  const session = readAuthSession(req);
  if (!session) {
    return sendAuthRequired(req, res);
  }

  req.authUser = session.username;
  return next();
}

function normalizeBaseUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }

  try {
    const parsed = new URL(raw);
    parsed.pathname = parsed.pathname.replace(/\/+$/g, "") || "/";
    parsed.search = "";
    parsed.hash = "";
    return parsed.pathname === "/" ? parsed.origin : `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

function formatUrl(protocol, host, port) {
  const safeProtocol = protocol === "https" ? "https" : "http";
  const safeHost = String(host || "").trim();
  const safePort = String(port || "").trim();

  if (!safeHost) {
    return "";
  }

  const wrappedHost = safeHost.includes(":") && !safeHost.startsWith("[") ? `[${safeHost}]` : safeHost;
  const isDefaultPort =
    !safePort ||
    (safeProtocol === "http" && safePort === "80") ||
    (safeProtocol === "https" && safePort === "443");

  return `${safeProtocol}://${wrappedHost}${isDefaultPort ? "" : `:${safePort}`}`;
}

async function fetchPublicIpAddress() {
  const now = Date.now();
  if (runtimeCache.publicIp && runtimeCache.publicIpExpiresAt > now) {
    return runtimeCache.publicIp;
  }

  try {
    const response = await fetch("https://api.ipify.org?format=json", {
      signal: AbortSignal.timeout(2000)
    });

    if (!response.ok) {
      return "";
    }

    const data = await response.json();
    const ip = String(data.ip || "").trim();
    if (!isPublicHostname(ip)) {
      return "";
    }

    runtimeCache.publicIp = ip;
    runtimeCache.publicIpExpiresAt = now + PUBLIC_IP_CACHE_TTL_MS;
    return ip;
  } catch {
    return "";
  }
}

async function resolvePublicHost(req) {
  if (PUBLIC_HOST) {
    const hostInfo = parseHostInput(PUBLIC_HOST);
    return hostInfo.hostname || PUBLIC_HOST;
  }

  if (PUBLIC_BASE_URL) {
    const hostInfo = parseHostInput(PUBLIC_BASE_URL);
    return hostInfo.hostname;
  }

  const requestHostInfo = getRequestHostInfo(req);
  if (isPublicHostname(requestHostInfo.hostname)) {
    return requestHostInfo.hostname;
  }

  return fetchPublicIpAddress();
}

async function resolveRuntimePublicHost() {
  if (PUBLIC_HOST) {
    const hostInfo = parseHostInput(PUBLIC_HOST);
    return hostInfo.hostname || PUBLIC_HOST;
  }

  if (PUBLIC_BASE_URL) {
    const hostInfo = parseHostInput(PUBLIC_BASE_URL);
    return hostInfo.hostname;
  }

  return fetchPublicIpAddress();
}

function getPanelPort(req, protocol) {
  const requestHostInfo = getRequestHostInfo(req);
  if (requestHostInfo.port) {
    return requestHostInfo.port;
  }

  if (PUBLIC_BASE_URL) {
    const publicInfo = parseHostInput(PUBLIC_BASE_URL, protocol);
    if (publicInfo.port) {
      return publicInfo.port;
    }
  }

  return String(PORT || (protocol === "https" ? "443" : "80"));
}

async function getPanelPublicUrl(req) {
  if (PUBLIC_BASE_URL) {
    return normalizeBaseUrl(PUBLIC_BASE_URL);
  }

  const protocol = getRequestProtocol(req);
  const host = await resolvePublicHost(req);
  const port = getPanelPort(req, protocol);
  return formatUrl(protocol, host, port);
}

function extractConflictingContainerName(errorMessage) {
  const match = String(errorMessage || "").match(/The container name "([^"]+)"/);
  if (!match) {
    return "";
  }

  return match[1].replace(/^\//, "");
}

function normalizeGithubRepoPath(repoPath) {
  const trimmed = String(repoPath || "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");

  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw new Error("仓库格式应为 owner/repo。");
  }

  const [owner, repo] = parts;
  const validName = /^[A-Za-z0-9_.-]+$/;
  if (!validName.test(owner) || !validName.test(repo)) {
    throw new Error("仓库地址包含非法字符。");
  }

  return `https://github.com/${owner}/${repo}.git`;
}

function normalizeRepoUrl(rawRepoUrl) {
  const raw = String(rawRepoUrl || "").trim();
  if (!raw) {
    throw new Error("仓库地址不能为空。");
  }

  if (raw.startsWith("git@github.com:")) {
    return normalizeGithubRepoPath(raw.slice("git@github.com:".length));
  }

  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("仓库地址格式不正确。");
    }

    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();
    if (host !== "github.com") {
      throw new Error("当前 CI/CD 流程仅支持 GitHub 仓库地址。");
    }

    return normalizeGithubRepoPath(parsed.pathname);
  }

  const text = raw.replace(/^www\./i, "");
  if (/^github\.com\//i.test(text)) {
    return normalizeGithubRepoPath(text.replace(/^github\.com\//i, ""));
  }

  return normalizeGithubRepoPath(text);
}

function normalizeEnvText(rawEnvText) {
  const text = String(rawEnvText || "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const entries = [];
  const seenKeys = new Set();

  for (let index = 0; index < lines.length; index += 1) {
    const originalLine = lines[index];
    const trimmedLine = originalLine.trim();

    if (!trimmedLine || trimmedLine.startsWith("#")) {
      continue;
    }

    const line = trimmedLine.startsWith("export ") ? trimmedLine.slice("export ".length).trimStart() : originalLine;
    const equalIndex = line.indexOf("=");
    if (equalIndex <= 0) {
      throw new Error(`环境变量第 ${index + 1} 行格式不正确，应为 KEY=value。`);
    }

    const key = line.slice(0, equalIndex).trim();
    const value = line.slice(equalIndex + 1);

    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`环境变量第 ${index + 1} 行变量名不合法: ${key || "(空)"}`);
    }

    if (seenKeys.has(key)) {
      throw new Error(`环境变量重复定义: ${key}`);
    }

    seenKeys.add(key);
    entries.push({ key, value });
  }

  if (entries.length === 0) {
    throw new Error("首次添加仓库时必须配置至少一个环境变量。");
  }

  return {
    keys: entries.map((entry) => entry.key),
    serialized: `${entries.map((entry) => `${entry.key}=${entry.value}`).join("\n")}\n`
  };
}

function runCommand(command, args, cwd, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: options.env || process.env,
      shell: false
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      } else {
        const err = new Error(
          `${command} ${args.join(" ")} exited with code ${code}\n${stderr || stdout}`
        );
        reject(err);
      }
    });
  });
}

function runComposeCommand(repo, composeArgs, cwd) {
  return runCommand("docker", ["compose", ...composeArgs], cwd, {
    env: buildComposeCommandEnv(repo, cwd)
  });
}

async function stopPreviousDeployment(repo, options = {}) {
  const cloneDir = getRepoDir(repo);
  if (!(await hasComposeFile(cloneDir))) {
    return false;
  }

  addRepoLog(repo, options.startMessage || "停止旧版 Docker Compose 服务");
  try {
    await runComposeCommand(repo, ["down", "--remove-orphans"], cloneDir);
    addRepoLog(repo, options.successMessage || "旧版 Docker Compose 服务已停止。");
    return true;
  } catch (error) {
    addRepoLog(
      repo,
      options.failureMessage || `停止旧版 Docker Compose 服务失败，继续后续流程: ${toSingleLine(error.message || error)}`
    );
    return false;
  }
}

async function getContainerOriginDetails(containerName) {
  let location = "";

  try {
    const { stdout } = await runCommand(
      "docker",
      [
        "inspect",
        containerName,
        "--format",
        "{{index .Config.Labels \"com.docker.compose.project.working_dir\"}}|{{index .Config.Labels \"com.docker.compose.project.config_files\"}}"
      ],
      __dirname
    );

    const [workingDir, configFiles] = stdout.split("|");
    const details = [];

    if (workingDir && workingDir !== "<no value>") {
      details.push(`工作目录 ${workingDir}`);
    }
    if (configFiles && configFiles !== "<no value>") {
      details.push(`Compose 文件 ${configFiles}`);
    }

    if (details.length > 0) {
      location = ` 当前占用者来自${details.join("，")}。`;
    }
  } catch {
    // Ignore inspect failures and fall back to the container name only.
  }

  return location;
}

async function listRepoContainerIds(repo) {
  try {
    const { stdout } = await runCommand(
      "docker",
      ["ps", "-q", "--filter", `label=com.docker.compose.project=${repo.id}`],
      __dirname
    );

    return stdout
      .split("\n")
      .map((entry) => entry.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function getRepoAccessUrls(repo, req, resolvedPublicHost = "") {
  const publicHost = resolvedPublicHost || (await resolvePublicHost(req));
  if (!publicHost) {
    return [];
  }

  const containerIds = await listRepoContainerIds(repo);
  if (containerIds.length === 0) {
    return [];
  }

  const seen = new Set();
  const urls = [];

  for (const containerId of containerIds) {
    try {
      const { stdout } = await runCommand(
        "docker",
        [
          "inspect",
          containerId,
          "--format",
          "{{index .Config.Labels \"com.docker.compose.service\"}}|{{json .NetworkSettings.Ports}}"
        ],
        __dirname
      );

      const separatorIndex = stdout.indexOf("|");
      const service = separatorIndex >= 0 ? stdout.slice(0, separatorIndex).trim() : "";
      const portsText = separatorIndex >= 0 ? stdout.slice(separatorIndex + 1).trim() : "{}";
      const ports = JSON.parse(portsText || "{}");
      if (!ports || typeof ports !== "object") {
        continue;
      }

      for (const [containerPort, bindings] of Object.entries(ports)) {
        if (!Array.isArray(bindings)) {
          continue;
        }

        for (const binding of bindings) {
          const hostPort = String(binding?.HostPort || "").trim();
          const hostIp = String(binding?.HostIp || "").trim();
          if (!hostPort) {
            continue;
          }

          if (hostIp && hostIp !== "0.0.0.0" && hostIp !== "::" && !isPublicHostname(hostIp)) {
            continue;
          }

          const targetHost = isPublicHostname(hostIp) ? hostIp : publicHost;
          const protocol = hostPort === "443" ? "https" : "http";
          const url = formatUrl(protocol, targetHost, hostPort);
          const key = `${service}|${containerPort}|${url}`;
          if (seen.has(key) || !url) {
            continue;
          }

          seen.add(key);
          urls.push({
            label: service ? `${service}: ${url}` : url,
            service: service || "service",
            containerPort,
            hostPort,
            url
          });
        }
      }
    } catch {
      // Ignore individual container inspection failures.
    }
  }

  return urls.sort((a, b) => {
    if (a.service !== b.service) {
      return a.service.localeCompare(b.service, "zh-CN");
    }
    return Number(a.hostPort) - Number(b.hostPort);
  });
}

function findLinkDeckRepo() {
  if (!LINK_DECK_REPO_URL) {
    return null;
  }

  return state.repos.find((repo) => repo.repoUrl === LINK_DECK_REPO_URL) || null;
}

async function resolveLinkDeckBaseUrl(resolvedPublicHost = "") {
  if (LINK_DECK_BASE_URL) {
    return LINK_DECK_BASE_URL;
  }

  const linkDeckRepo = findLinkDeckRepo();
  if (!linkDeckRepo) {
    return "";
  }

  const publicHost = resolvedPublicHost || (await resolveRuntimePublicHost());
  if (!publicHost) {
    return "";
  }

  const accessUrls = await getRepoAccessUrls(linkDeckRepo, null, publicHost);
  const primaryAccessUrl = choosePrimaryAccessUrl(accessUrls);
  return normalizeBaseUrl(primaryAccessUrl?.url || "");
}

async function registerRepoInLinkDeck(repo) {
  if (repo.repoUrl === LINK_DECK_REPO_URL) {
    addRepoLog(repo, "当前仓库是 link-deck，本次跳过自动注册。");
    return;
  }

  const publicHost = await resolveRuntimePublicHost();
  if (!publicHost) {
    addRepoLog(repo, "无法解析公网主机名，跳过 link-deck 注册。");
    return;
  }

  const linkDeckBaseUrl = await resolveLinkDeckBaseUrl(publicHost);
  if (!linkDeckBaseUrl) {
    addRepoLog(repo, "未找到可用的 link-deck 入口，跳过自动注册。");
    return;
  }

  const accessUrls = await getRepoAccessUrls(repo, null, publicHost);
  const primaryAccessUrl = choosePrimaryAccessUrl(accessUrls);
  if (!primaryAccessUrl?.url) {
    addRepoLog(repo, "未发现可公开访问的端口，跳过 link-deck 注册。");
    return;
  }

  const site = buildLinkDeckSitePayload(repo, primaryAccessUrl, LINK_DECK_CATEGORY);

  try {
    const result = await syncLinkDeckSiteRegistration({
      baseUrl: linkDeckBaseUrl,
      site,
      timeoutMs: LINK_DECK_TIMEOUT_MS,
      retries: LINK_DECK_RETRY_COUNT
    });

    if (result.status === "created") {
      addRepoLog(repo, `已注册到 link-deck: ${site.url}`);
      return;
    }

    if (result.status === "updated") {
      addRepoLog(repo, `已更新 link-deck 条目: ${site.url}`);
      return;
    }

    addRepoLog(repo, `link-deck 已存在相同地址，跳过注册: ${site.url}`);
  } catch (error) {
    addRepoLog(repo, `同步到 link-deck 失败: ${toSingleLine(error.message || error)}`);
  }
}

async function buildContainerConflictMessage(errorMessage) {
  const containerName = extractConflictingContainerName(errorMessage);
  if (!containerName) {
    return "";
  }

  const location = await getContainerOriginDetails(containerName);

  return `检测到固定容器名冲突: ${containerName}。${location}系统已尝试自动清理旧容器，但冲突仍未解除，请检查同名容器是否被其他流程持续拉起，或移除目标仓库 Compose 文件中的 container_name。`;
}

async function runComposeUpWithConflictCleanup(repo, cloneDir) {
  const attemptedConflicts = new Set();

  while (attemptedConflicts.size < 5) {
    try {
      await runComposeCommand(repo, ["up", "--build", "-d"], cloneDir);
      return;
    } catch (error) {
      const conflictName = extractConflictingContainerName(error.message || error);
      if (!conflictName || attemptedConflicts.has(conflictName)) {
        const conflictMessage = await buildContainerConflictMessage(error.message || error);
        if (conflictMessage) {
          throw new Error(conflictMessage);
        }
        throw error;
      }

      attemptedConflicts.add(conflictName);
      const location = await getContainerOriginDetails(conflictName);
      addRepoLog(
        repo,
        `检测到同名旧容器 ${conflictName}。${location}准备强制删除后重试部署。`
      );

      try {
        await runCommand("docker", ["rm", "-f", conflictName], __dirname);
        addRepoLog(repo, `已删除旧容器 ${conflictName}。`);
      } catch (removeError) {
        const detail = toSingleLine(removeError.message || removeError);
        throw new Error(`自动删除旧容器 ${conflictName} 失败: ${detail}`);
      }
    }
  }

  throw new Error("检测到过多固定容器名冲突，已停止自动重试。");
}

async function getRemoteHeadCommit(repoUrl, branch) {
  const { stdout } = await runCommand("git", ["ls-remote", repoUrl, `refs/heads/${branch}`], __dirname);
  const line = stdout.split("\n").find(Boolean) || "";
  const commit = line.split(/\s+/)[0];
  if (!commit) {
    throw new Error("无法获取远端分支提交哈希，请确认仓库地址和分支名称。");
  }
  return commit;
}

async function cloneRepoToTemporaryDir(repoUrl, branch) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "deploy-nexus-analysis-"));

  try {
    await runCommand(
      "git",
      ["clone", "--depth", "1", "--branch", branch, "--single-branch", repoUrl, tempDir],
      __dirname
    );
    return tempDir;
  } catch (error) {
    await fs.rm(tempDir, { recursive: true, force: true });
    throw error;
  }
}

async function fullRedeploy(repo) {
  const cloneDir = getRepoDir(repo);
  await fs.mkdir(WORK_ROOT, { recursive: true });
  await stopPreviousDeployment(repo);
  await fs.rm(cloneDir, { recursive: true, force: true });

  addRepoLog(repo, "开始重新克隆仓库");
  await runCommand(
    "git",
    ["clone", "--branch", repo.branch, "--single-branch", repo.repoUrl, cloneDir],
    __dirname
  );
  addRepoLog(repo, "仓库克隆完成。");

  if (repo.envFileContent) {
    await fs.writeFile(path.join(cloneDir, ".env"), repo.envFileContent, "utf8");
    addRepoLog(repo, `已写入部署环境变量 (${repo.envKeys.length} 项)。`);
  }

  addRepoLog(repo, "执行 docker compose up --build -d");
  await runComposeUpWithConflictCleanup(repo, cloneDir);
  repo.lastDeployedAt = new Date().toISOString();
  addRepoLog(repo, "docker compose 更新完成。");
  await registerRepoInLinkDeck(repo);
}

async function checkAndDeployIfNeeded(repo) {
  if (repo.inProgress) {
    return { changed: false, skipped: true, reason: "上一次任务仍在执行中。" };
  }

  repo.inProgress = true;
  repo.lastError = "";
  repo.lastCheckedAt = new Date().toISOString();

  try {
    addRepoLog(repo, "检查远端仓库");
    const commit = await getRemoteHeadCommit(repo.repoUrl, repo.branch);
    addRepoLog(repo, `远端最新提交: ${commit}`);

    const changed = repo.lastRemoteCommit !== commit;
    if (!changed) {
      addRepoLog(repo, "无代码变化，跳过部署。");
      return { changed: false, commit };
    }

    addRepoLog(repo, `检测到新提交，从 ${repo.lastRemoteCommit || "无"} 更新到 ${commit}`);
    await fullRedeploy(repo);
    repo.lastRemoteCommit = commit;
    return { changed: true, commit };
  } catch (error) {
    repo.lastError = error.message || String(error);
    addRepoLog(repo, `执行失败: ${repo.lastError}`);
    throw error;
  } finally {
    repo.inProgress = false;
  }
}

app.use(express.json());

app.get("/login", (req, res) => {
  if (!AUTH_ENABLED) {
    return res.redirect("/");
  }

  const session = readAuthSession(req);
  if (session) {
    return res.redirect(getLoginRedirectTarget(req));
  }

  return res.sendFile(LOGIN_PAGE_PATH);
});

app.get("/api/auth/status", (req, res) => {
  const session = readAuthSession(req);
  res.json({
    enabled: AUTH_ENABLED,
    authenticated: !AUTH_ENABLED || Boolean(session),
    username: session?.username || "",
    defaultUsername: AUTH_USERNAME
  });
});

app.post("/api/auth/login", (req, res) => {
  if (!AUTH_ENABLED) {
    return res.json({ ok: true, enabled: false });
  }

  const username = String(req.body.username || "").trim();
  const password = String(req.body.password || "");
  if (!safeCompareText(username, AUTH_USERNAME) || !safeCompareText(password, AUTH_PASSWORD)) {
    addLog(`登录失败: ${username || "(空用户名)"}`);
    return res.status(401).json({ error: "用户名或密码错误。" });
  }

  setAuthSessionCookie(res, req, username);
  addLog(`用户登录: ${username}`);
  return res.json({ ok: true, username });
});

app.post("/api/auth/logout", (req, res) => {
  const session = readAuthSession(req);
  clearAuthSessionCookie(res, req);
  if (session?.username) {
    addLog(`用户退出: ${session.username}`);
  }
  res.json({ ok: true });
});

app.use(requireAuth);
app.use(express.static(path.join(__dirname, "public")));

app.post("/api/repo-analysis", async (req, res) => {
  let repoUrl = "";
  try {
    repoUrl = normalizeRepoUrl(req.body.repoUrl);
  } catch (error) {
    return res.status(400).json({ error: error.message || "仓库地址不合法。" });
  }

  const branch = String(req.body.branch || "main").trim() || "main";
  if (!branch) {
    return res.status(400).json({ error: "分支不能为空。" });
  }

  let repoDir = "";
  try {
    repoDir = await cloneRepoToTemporaryDir(repoUrl, branch);
    const analysis = await analyzeRepoConfig({
      repoUrl,
      branch,
      repoDir,
      aiConfig: {
        baseUrl: AI_ANALYZER_BASE_URL,
        apiKey: AI_ANALYZER_API_KEY,
        model: AI_ANALYZER_MODEL,
        timeoutMs: AI_ANALYZER_TIMEOUT_MS
      }
    });

    res.json({
      ok: true,
      analysis
    });
  } catch (error) {
    res.status(500).json({
      error: toSingleLine(error.message || error) || "仓库分析失败。"
    });
  } finally {
    if (repoDir) {
      await fs.rm(repoDir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

function buildRepoConfigView(repo) {
  return {
    id: repo.id,
    repoUrl: repo.repoUrl,
    branch: repo.branch,
    envKeyCount: repo.envKeys.length,
    envKeys: repo.envKeys
  };
}

function buildRepoEditView(repo) {
  return {
    ...buildRepoConfigView(repo),
    envText: repo.envFileContent
  };
}

async function buildRepoStatusView(repo, req, resolvedPublicHost = "") {
  return {
    id: repo.id,
    repoUrl: repo.repoUrl,
    branch: repo.branch,
    lastRemoteCommit: repo.lastRemoteCommit,
    lastCheckedAt: repo.lastCheckedAt,
    lastDeployedAt: repo.lastDeployedAt,
    lastError: repo.lastError,
    inProgress: repo.inProgress,
    envKeyCount: repo.envKeys.length,
    envKeys: repo.envKeys,
    accessUrls: await getRepoAccessUrls(repo, req, resolvedPublicHost),
    logs: repo.logs
  };
}

async function updateRepoEnvAndRedeploy(repo, envConfig) {
  if (repo.inProgress) {
    throw new Error("该仓库当前正在执行任务，请稍后再试。");
  }

  repo.inProgress = true;
  repo.lastError = "";
  repo.lastCheckedAt = new Date().toISOString();
  repo.envKeys = envConfig.keys;
  repo.envFileContent = envConfig.serialized;

  try {
    addRepoLog(repo, `已更新部署环境变量 (${repo.envKeys.length} 项)，准备立即重部署。`);
    const commit = await getRemoteHeadCommit(repo.repoUrl, repo.branch);
    addRepoLog(repo, `远端最新提交: ${commit}`);
    await fullRedeploy(repo);
    repo.lastRemoteCommit = commit;
    return { commit };
  } catch (error) {
    repo.lastError = error.message || String(error);
    addRepoLog(repo, `执行失败: ${repo.lastError}`);
    throw error;
  } finally {
    repo.inProgress = false;
  }
}

app.get("/api/repos", (req, res) => {
  res.json({
    repos: state.repos.map(buildRepoConfigView)
  });
});

app.get("/api/repos/:id", (req, res) => {
  const id = String(req.params.id || "");
  const repo = state.repos.find((entry) => entry.id === id);
  if (!repo) {
    return res.status(404).json({ error: "仓库不存在。" });
  }

  res.json({
    repo: buildRepoEditView(repo)
  });
});

app.post("/api/repos", async (req, res) => {
  let repoUrl = "";
  let envConfig;
  try {
    repoUrl = normalizeRepoUrl(req.body.repoUrl);
    envConfig = normalizeEnvText(req.body.envText);
  } catch (error) {
    return res.status(400).json({ error: error.message || "仓库地址不合法。" });
  }

  const branch = String(req.body.branch || "main").trim();

  if (!branch) {
    return res.status(400).json({ error: "分支不能为空。" });
  }

  const duplicate = state.repos.find((repo) => repo.repoUrl === repoUrl && repo.branch === branch);
  if (duplicate) {
    return res.status(409).json({ error: "该仓库和分支已存在。" });
  }

  const repo = {
    id: buildRepoId(repoUrl, branch),
    repoUrl,
    branch,
    lastRemoteCommit: "",
    lastCheckedAt: "",
    lastDeployedAt: "",
    lastError: "",
    inProgress: false,
    envKeys: envConfig.keys,
    envFileContent: envConfig.serialized,
    logs: []
  };
  state.repos.push(repo);
  addRepoLog(repo, `已添加到 CI/CD 监控列表，已记录 ${repo.envKeys.length} 项环境变量。`);

  res.json({ ok: true, repo: buildRepoConfigView(repo) });
});

app.put("/api/repos/:id", async (req, res) => {
  const id = String(req.params.id || "");
  const repo = state.repos.find((entry) => entry.id === id);
  if (!repo) {
    return res.status(404).json({ error: "仓库不存在。" });
  }

  if (repo.inProgress) {
    return res.status(409).json({ error: "该仓库当前正在执行任务，请稍后再试。" });
  }

  let envConfig;
  try {
    envConfig = normalizeEnvText(req.body.envText);
  } catch (error) {
    return res.status(400).json({ error: error.message || "环境变量格式不正确。" });
  }

  try {
    await updateRepoEnvAndRedeploy(repo, envConfig);
    res.json({
      ok: true,
      repo: buildRepoConfigView(repo)
    });
  } catch (error) {
    res.status(500).json({ error: error.message || "更新失败。" });
  }
});

app.delete("/api/repos/:id", async (req, res) => {
  const id = String(req.params.id || "");
  const index = state.repos.findIndex((repo) => repo.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "仓库不存在。" });
  }

  const [repo] = state.repos.splice(index, 1);
  addLog(`已移除 CI/CD 监控仓库: ${repo.repoUrl} (${repo.branch})`);

  try {
    await stopPreviousDeployment(repo, {
      startMessage: "移除仓库前停止 Docker Compose 服务",
      successMessage: "移除仓库前已停止 Docker Compose 服务。",
      failureMessage: "移除仓库前停止 Docker Compose 服务失败，继续删除工作目录。"
    });
    await fs.rm(getRepoDir(repo), { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }

  res.json({ ok: true });
});

app.get("/api/status", async (req, res) => {
  const resolvedPublicHost = await resolvePublicHost(req);
  res.json({
    checkInProgress: state.checkInProgress,
    publicPanelUrl: await getPanelPublicUrl(req),
    publicHost: resolvedPublicHost,
    repos: await Promise.all(state.repos.map((repo) => buildRepoStatusView(repo, req, resolvedPublicHost))),
    logs: state.logs
  });
});

app.post("/api/check", async (req, res) => {
  if (state.checkInProgress) {
    return res.json({
      ok: true,
      skipped: true,
      reason: "全局检查任务仍在执行中。"
    });
  }

  if (state.repos.length === 0) {
    return res.json({ ok: true, skipped: true, reason: "暂无仓库，跳过检查。" });
  }

  state.checkInProgress = true;
  try {
    const results = [];
    for (const repo of state.repos) {
      try {
        const result = await checkAndDeployIfNeeded(repo);
        results.push({ id: repo.id, ok: true, ...result });
      } catch (error) {
        results.push({
          id: repo.id,
          ok: false,
          error: error.message || "检查失败"
        });
      }
    }

    res.json({ ok: true, results });
  } finally {
    state.checkInProgress = false;
  }
});

app.listen(PORT, HOST, () => {
  console.log(`CI/CD monitor listening on http://${HOST}:${PORT}`);
});
