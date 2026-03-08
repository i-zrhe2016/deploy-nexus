const repoForm = document.getElementById("repoForm");
const repoInput = document.getElementById("repoUrl");
const branchInput = document.getElementById("branch");
const envTextInput = document.getElementById("envText");
const saveBtn = document.getElementById("saveBtn");
const formStatusEl = document.getElementById("formStatus");
const repoListEl = document.getElementById("repoList");
const logsEl = document.getElementById("logs");
const systemBadgeEl = document.getElementById("systemBadge");
const lastUpdatedEl = document.getElementById("lastUpdated");
const statReposEl = document.getElementById("statRepos");
const statRunningEl = document.getElementById("statRunning");
const statHealthyEl = document.getElementById("statHealthy");

const POLL_INTERVAL_MS = 5000;

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));

  if (!res.ok) {
    throw new Error(data.error || "请求失败");
  }

  return data;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDateTime(value) {
  if (!value) {
    return "-";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }

  return date.toLocaleString("zh-CN", {
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
}

function compactCommit(hash) {
  const text = String(hash || "").trim();
  if (!text) {
    return "-";
  }
  return text.length > 12 ? text.slice(0, 12) : text;
}

function setFormStatus(message, type = "info") {
  formStatusEl.textContent = message;
  formStatusEl.classList.remove("error", "success", "loading");

  if (type === "error" || type === "success" || type === "loading") {
    formStatusEl.classList.add(type);
  }
}

function getRepoTone(repo) {
  if (repo.inProgress) {
    return { className: "running", label: "执行中" };
  }

  if (repo.lastError) {
    return { className: "error", label: "异常" };
  }

  if (repo.lastRemoteCommit) {
    return { className: "healthy", label: "健康" };
  }

  return { className: "idle", label: "待机" };
}

function renderRepoList(repos) {
  if (!Array.isArray(repos) || repos.length === 0) {
    repoListEl.innerHTML = `
      <article class="repo-card empty">
        <p class="repo-note">暂无仓库。先添加一个 GitHub 仓库开始自动部署监控。</p>
      </article>
    `;
    return;
  }

  repoListEl.innerHTML = repos
    .map((repo) => {
      const tone = getRepoTone(repo);
      const repoUrl = escapeHtml(repo.repoUrl);
      const branch = escapeHtml(repo.branch);
      const lastChecked = formatDateTime(repo.lastCheckedAt);
      const lastDeployed = formatDateTime(repo.lastDeployedAt);
      const lastCommit = escapeHtml(compactCommit(repo.lastRemoteCommit));
      const envKeys = Array.isArray(repo.envKeys) ? repo.envKeys : [];
      const envKeyCount = Number.isFinite(repo.envKeyCount) ? repo.envKeyCount : envKeys.length;
      const envSummary = envKeys.length > 0 ? escapeHtml(envKeys.join(", ")) : "未配置";

      return `
        <article class="repo-card">
          <div class="repo-top">
            <div class="repo-main">
              <p class="repo-title">${repoUrl}</p>
              <p class="repo-branch">分支: ${branch}</p>
            </div>
            <div class="repo-ops">
              <span class="status-pill ${tone.className}">${tone.label}</span>
              <button class="remove-btn" data-remove-id="${escapeHtml(repo.id)}">移除</button>
            </div>
          </div>

          <div class="repo-grid">
            <div class="meta-block">
              <p class="meta-k">最近检查</p>
              <p class="meta-v">${escapeHtml(lastChecked)}</p>
            </div>
            <div class="meta-block">
              <p class="meta-k">最近部署</p>
              <p class="meta-v">${escapeHtml(lastDeployed)}</p>
            </div>
            <div class="meta-block">
              <p class="meta-k">最近提交</p>
              <p class="meta-v">${lastCommit}</p>
            </div>
            <div class="meta-block">
              <p class="meta-k">环境变量</p>
              <p class="meta-v">${escapeHtml(`${envKeyCount} 项`)}</p>
            </div>
          </div>

          <p class="repo-note repo-env">变量名: ${envSummary}</p>

          ${
            repo.lastError
              ? `<p class="repo-error">错误: ${escapeHtml(repo.lastError)}</p>`
              : '<p class="repo-note">暂无异常，部署链路正常。</p>'
          }
        </article>
      `;
    })
    .join("");
}

function renderSummary(data) {
  const repos = Array.isArray(data.repos) ? data.repos : [];
  const runningCount = repos.filter((repo) => Boolean(repo.inProgress)).length;
  const healthyCount = repos.filter((repo) => !repo.lastError).length;

  statReposEl.textContent = String(repos.length);
  statRunningEl.textContent = String(runningCount);
  statHealthyEl.textContent = String(healthyCount);

  if (data.checkInProgress) {
    systemBadgeEl.textContent = "全局检查中";
    systemBadgeEl.classList.remove("badge-idle");
    systemBadgeEl.classList.add("badge-running");
  } else {
    systemBadgeEl.textContent = "系统空闲";
    systemBadgeEl.classList.remove("badge-running");
    systemBadgeEl.classList.add("badge-idle");
  }

  lastUpdatedEl.textContent = `最近同步: ${formatDateTime(new Date().toISOString())}`;
}

function renderLogs(logs) {
  if (!Array.isArray(logs) || logs.length === 0) {
    logsEl.textContent = "暂无日志，等待首次检查任务执行。";
    return;
  }

  logsEl.textContent = logs.join("\n");
}

function renderStatus(data) {
  renderSummary(data);
  renderRepoList(data.repos || []);
  renderLogs(data.logs || []);
}

async function addRepo() {
  const repoUrl = repoInput.value.trim();
  const branch = branchInput.value.trim() || "main";
  const envText = envTextInput.value.replace(/\r\n?/g, "\n").trim();

  if (!envText) {
    throw new Error("首次添加仓库时必须在页面配置环境变量。");
  }

  const data = await fetchJson("/api/repos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repoUrl, branch, envText })
  });

  repoInput.value = "";
  branchInput.value = data.repo?.branch || branch;
  envTextInput.value = "";

  return data;
}

async function deleteRepo(id) {
  await fetchJson(`/api/repos/${id}`, { method: "DELETE" });
}

async function refreshStatus() {
  const status = await fetchJson("/api/status");
  renderStatus(status);
}

async function poll() {
  try {
    await fetchJson("/api/check", { method: "POST" });
  } catch (error) {
    setFormStatus(`检查任务异常: ${error.message}`, "error");
  }

  try {
    await refreshStatus();
  } catch (error) {
    setFormStatus(`状态刷新失败: ${error.message}`, "error");
  }
}

repoForm.addEventListener("submit", async (event) => {
  event.preventDefault();

  saveBtn.disabled = true;
  setFormStatus("正在添加仓库...", "loading");

  try {
    const data = await addRepo();
    setFormStatus(`已添加: ${data.repo?.repoUrl || "仓库"}`, "success");
    await refreshStatus();
  } catch (error) {
    setFormStatus(`添加失败: ${error.message}`, "error");
  } finally {
    saveBtn.disabled = false;
  }
});

repoListEl.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }

  const button = target.closest("button[data-remove-id]");
  if (!button) {
    return;
  }

  const id = button.getAttribute("data-remove-id");
  if (!id) {
    return;
  }

  try {
    await deleteRepo(id);
    setFormStatus("仓库已移除", "success");
    await refreshStatus();
  } catch (error) {
    setFormStatus(`删除失败: ${error.message}`, "error");
  }
});

async function init() {
  branchInput.value = "main";
  setFormStatus("系统已启动，自动轮询中。");
  await poll();
  setInterval(poll, POLL_INTERVAL_MS);
}

init();
