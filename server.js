const express = require("express");
const fs = require("fs/promises");
const path = require("path");
const { spawn } = require("child_process");
const { randomUUID } = require("crypto");

const app = express();
const PORT = process.env.PORT || 666;
const HOST = process.env.HOST || "0.0.0.0";
const WORK_ROOT = path.join(__dirname, "workspaces");

const state = {
  repos: [],
  checkInProgress: false,
  logs: []
};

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

function runCommand(command, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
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

async function getRemoteHeadCommit(repoUrl, branch) {
  const { stdout } = await runCommand("git", ["ls-remote", repoUrl, `refs/heads/${branch}`], __dirname);
  const line = stdout.split("\n").find(Boolean) || "";
  const commit = line.split(/\s+/)[0];
  if (!commit) {
    throw new Error("无法获取远端分支提交哈希，请确认仓库地址和分支名称。");
  }
  return commit;
}

async function fullRedeploy(repo) {
  const cloneDir = getRepoDir(repo);
  await fs.mkdir(WORK_ROOT, { recursive: true });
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
  await runCommand("docker", ["compose", "up", "--build", "-d"], cloneDir);
  repo.lastDeployedAt = new Date().toISOString();
  addRepoLog(repo, "docker compose 更新完成。");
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
app.use(express.static(path.join(__dirname, "public")));

function buildRepoConfigView(repo) {
  return {
    id: repo.id,
    repoUrl: repo.repoUrl,
    branch: repo.branch,
    envKeyCount: repo.envKeys.length,
    envKeys: repo.envKeys
  };
}

function buildRepoStatusView(repo) {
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
    logs: repo.logs
  };
}

app.get("/api/repos", (req, res) => {
  res.json({
    repos: state.repos.map(buildRepoConfigView)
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
    id: randomUUID(),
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

app.delete("/api/repos/:id", async (req, res) => {
  const id = String(req.params.id || "");
  const index = state.repos.findIndex((repo) => repo.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "仓库不存在。" });
  }

  const [repo] = state.repos.splice(index, 1);
  addLog(`已移除 CI/CD 监控仓库: ${repo.repoUrl} (${repo.branch})`);

  try {
    await fs.rm(getRepoDir(repo), { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }

  res.json({ ok: true });
});

app.get("/api/status", (req, res) => {
  res.json({
    checkInProgress: state.checkInProgress,
    repos: state.repos.map(buildRepoStatusView),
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
