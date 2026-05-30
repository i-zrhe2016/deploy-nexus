const repoForm = document.getElementById("repoForm");
const repoInput = document.getElementById("repoUrl");
const branchInput = document.getElementById("branch");
const envTextInput = document.getElementById("envText");
const analyzeBtn = document.getElementById("analyzeBtn");
const saveBtn = document.getElementById("saveBtn");
const cancelEditBtn = document.getElementById("cancelEditBtn");
const formHintEl = document.getElementById("formHint");
const formStatusEl = document.getElementById("formStatus");
const analysisCardEl = document.getElementById("analysisCard");
const analysisSummaryEl = document.getElementById("analysisSummary");
const analysisModeEl = document.getElementById("analysisMode");
const analysisListEl = document.getElementById("analysisList");
const analysisNotesEl = document.getElementById("analysisNotes");
const analysisSourcesEl = document.getElementById("analysisSources");
const repoListEl = document.getElementById("repoList");
const logsEl = document.getElementById("logs");
const systemBadgeEl = document.getElementById("systemBadge");
const lastUpdatedEl = document.getElementById("lastUpdated");
const currentUserEl = document.getElementById("currentUser");
const publicPanelUrlEl = document.getElementById("publicPanelUrl");
const logoutBtn = document.getElementById("logoutBtn");
const statReposEl = document.getElementById("statRepos");
const statRunningEl = document.getElementById("statRunning");
const statHealthyEl = document.getElementById("statHealthy");

const POLL_INTERVAL_MS = 5000;

let editingRepoId = "";
let analysisInProgress = false;
let autoAnalyzeTimer = 0;
let lastSuggestedEnvText = "";
let lastAnalysisKey = "";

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

function normalizeMultilineText(value) {
  return String(value || "").replace(/\r\n?/g, "\n").trim();
}

function buildAnalysisKey() {
  const repoUrl = repoInput.value.trim().toLowerCase();
  const branch = (branchInput.value.trim() || "main").toLowerCase();
  return repoUrl ? `${repoUrl}#${branch}` : "";
}

function setFormStatus(message, type = "info") {
  formStatusEl.textContent = message;
  formStatusEl.classList.remove("error", "success", "loading");

  if (type === "error" || type === "success" || type === "loading") {
    formStatusEl.classList.add(type);
  }
}

function resetAnalysis() {
  analysisCardEl.hidden = true;
  analysisSummaryEl.textContent = "";
  analysisModeEl.textContent = "AI";
  analysisModeEl.classList.remove("heuristic");
  analysisListEl.innerHTML = "";
  analysisNotesEl.innerHTML = "";
  analysisSourcesEl.innerHTML = "";
  lastAnalysisKey = "";
}

function renderAnalysis(analysis) {
  const variables = Array.isArray(analysis.variables) ? analysis.variables : [];
  const notes = Array.isArray(analysis.notes) ? analysis.notes : [];
  const warnings = Array.isArray(analysis.warnings) ? analysis.warnings : [];
  const sourceFiles = Array.isArray(analysis.sourceFiles) ? analysis.sourceFiles : [];
  const mode = String(analysis.mode || "ai").toLowerCase();

  analysisCardEl.hidden = false;
  analysisSummaryEl.textContent = analysis.summary || "已生成环境变量建议。";
  analysisModeEl.textContent = mode === "ai" ? "AI" : "规则";
  analysisModeEl.classList.toggle("heuristic", mode !== "ai");

  analysisListEl.innerHTML = variables
    .slice(0, 8)
    .map((entry) => {
      const key = escapeHtml(entry.key || "");
      const value = escapeHtml(entry.suggestedValue || "(留空)");
      const reason = escapeHtml(entry.reason || "已识别该变量引用。");
      return `
        <article class="analysis-chip">
          <p class="analysis-chip-k">${key}</p>
          <p class="analysis-chip-v">建议值: ${value}</p>
          <p class="analysis-chip-v">${reason}</p>
        </article>
      `;
    })
    .join("");

  analysisNotesEl.innerHTML = [
    ...notes.map((entry) => `<p class="analysis-line">${escapeHtml(entry)}</p>`),
    ...warnings.map((entry) => `<p class="analysis-line warn">${escapeHtml(entry)}</p>`)
  ].join("");

  analysisSourcesEl.innerHTML = sourceFiles
    .slice(0, 10)
    .map((entry) => `<span class="analysis-source">${escapeHtml(entry)}</span>`)
    .join("");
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

function renderAccessUrls(repo) {
  const accessUrls = Array.isArray(repo.accessUrls) ? repo.accessUrls : [];
  if (accessUrls.length === 0) {
    return '<p class="repo-note repo-access">公网访问地址将在容器启动并暴露端口后显示。</p>';
  }

  return `
    <div class="repo-access">
      <p class="repo-note">公网访问地址</p>
      <div class="access-list">
        ${accessUrls
          .map((entry) => {
            const url = escapeHtml(entry.url || "");
            const label = escapeHtml(entry.label || entry.url || "");
            return `<a class="access-link" href="${url}" target="_blank" rel="noreferrer noopener">${label}</a>`;
          })
          .join("")}
      </div>
    </div>
  `;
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
              <div class="repo-action-row">
                <button class="edit-btn" data-edit-id="${escapeHtml(repo.id)}">编辑变量</button>
                <button class="remove-btn" data-remove-id="${escapeHtml(repo.id)}">移除</button>
              </div>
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
          ${renderAccessUrls(repo)}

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
  const publicPanelUrl = String(data.publicPanelUrl || "").trim() || window.location.origin;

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
  publicPanelUrlEl.href = publicPanelUrl;
  publicPanelUrlEl.innerHTML = `<span>公网访问</span><strong>${escapeHtml(publicPanelUrl)}</strong>`;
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

function setEditMode(repo) {
  editingRepoId = repo.id;
  repoInput.value = repo.repoUrl || "";
  branchInput.value = repo.branch || "main";
  envTextInput.value = repo.envText || "";
  lastSuggestedEnvText = normalizeMultilineText(repo.envText || "");
  repoInput.readOnly = true;
  branchInput.readOnly = true;
  analyzeBtn.textContent = "重新分析仓库";
  saveBtn.textContent = "保存变量并重部署";
  cancelEditBtn.hidden = false;
  formHintEl.textContent = "编辑模式下可直接修改当前仓库的环境变量，保存后会立即触发一次重部署。也可以先点“重新分析仓库”生成推荐值，再手动确认。";
  resetAnalysis();
}

function resetForm() {
  editingRepoId = "";
  repoInput.readOnly = false;
  branchInput.readOnly = false;
  repoInput.value = "";
  branchInput.value = "main";
  envTextInput.value = "";
  analyzeBtn.textContent = "AI 分析仓库";
  saveBtn.textContent = "添加到监控";
  cancelEditBtn.hidden = true;
  lastSuggestedEnvText = "";
  formHintEl.textContent = "首次添加仓库时必须在页面配置环境变量，按 `.env` 格式填写，每行一个 `KEY=value`。后续可直接编辑变量并立即重部署。";
  resetAnalysis();
}

async function requestRepoAnalysis({ auto = false } = {}) {
  const repoUrl = repoInput.value.trim();
  const branch = branchInput.value.trim() || "main";
  const analysisKey = buildAnalysisKey();
  const currentEnvText = normalizeMultilineText(envTextInput.value);

  if (!repoUrl) {
    if (!auto) {
      throw new Error("请先输入仓库地址。");
    }
    return null;
  }

  if (auto) {
    if (editingRepoId) {
      return null;
    }
    if (analysisInProgress) {
      return null;
    }
    if (currentEnvText && currentEnvText !== lastSuggestedEnvText) {
      return null;
    }
    if (analysisKey && analysisKey === lastAnalysisKey && currentEnvText === lastSuggestedEnvText) {
      return null;
    }
  }

  analysisInProgress = true;
  analyzeBtn.disabled = true;
  setFormStatus(auto ? "正在自动分析仓库配置..." : "正在分析仓库配置并推荐变量...", "loading");

  try {
    const data = await fetchJson("/api/repo-analysis", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl, branch })
    });

    const analysis = data.analysis || {};
    if (analysis.envText) {
      envTextInput.value = normalizeMultilineText(analysis.envText);
      lastSuggestedEnvText = normalizeMultilineText(analysis.envText);
    }
    lastAnalysisKey = analysisKey;
    renderAnalysis(analysis);
    setFormStatus(
      `${analysis.mode === "ai" ? "AI" : "规则"}分析完成，已推荐 ${Array.isArray(analysis.variables) ? analysis.variables.length : 0} 项变量。`,
      "success"
    );
    return analysis;
  } catch (error) {
    if (!auto) {
      throw error;
    }
    setFormStatus(`自动分析失败: ${error.message}`, "error");
    return null;
  } finally {
    analysisInProgress = false;
    analyzeBtn.disabled = false;
  }
}

function scheduleAutoAnalysis() {
  clearTimeout(autoAnalyzeTimer);
  if (editingRepoId) {
    return;
  }

  const analysisKey = buildAnalysisKey();
  if (!analysisKey) {
    return;
  }

  autoAnalyzeTimer = window.setTimeout(() => {
    requestRepoAnalysis({ auto: true }).catch(() => {});
  }, 700);
}

function handleRepoIdentityChange() {
  if (editingRepoId) {
    return;
  }

  const currentEnvText = normalizeMultilineText(envTextInput.value);
  if (currentEnvText && currentEnvText === lastSuggestedEnvText) {
    envTextInput.value = "";
  }

  resetAnalysis();
  scheduleAutoAnalysis();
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

  resetForm();
  branchInput.value = data.repo?.branch || branch;
  return data;
}

async function updateRepo(id) {
  const envText = envTextInput.value.replace(/\r\n?/g, "\n").trim();
  if (!envText) {
    throw new Error("环境变量不能为空。");
  }

  const data = await fetchJson(`/api/repos/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ envText })
  });

  resetForm();
  return data;
}

async function loadRepoDetail(id) {
  const data = await fetchJson(`/api/repos/${id}`);
  return data.repo;
}

async function deleteRepo(id) {
  await fetchJson(`/api/repos/${id}`, { method: "DELETE" });
}

async function refreshStatus() {
  const status = await fetchJson("/api/status");
  renderStatus(status);
}

async function refreshAuthStatus() {
  const status = await fetchJson("/api/auth/status");
  if (status.enabled && status.authenticated) {
    currentUserEl.hidden = false;
    currentUserEl.textContent = `已登录: ${status.username || status.defaultUsername || "admin"}`;
    logoutBtn.hidden = false;
    return;
  }

  currentUserEl.hidden = true;
  currentUserEl.textContent = "";
  logoutBtn.hidden = true;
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

  const isEditing = Boolean(editingRepoId);
  saveBtn.disabled = true;
  analyzeBtn.disabled = true;
  cancelEditBtn.disabled = true;
  setFormStatus(isEditing ? "正在保存变量并重部署..." : "正在添加仓库...", "loading");

  try {
    const data = isEditing ? await updateRepo(editingRepoId) : await addRepo();
    setFormStatus(
      isEditing ? `变量已更新并触发重部署: ${data.repo?.repoUrl || "仓库"}` : `已添加: ${data.repo?.repoUrl || "仓库"}`,
      "success"
    );
    await refreshStatus();
  } catch (error) {
    setFormStatus(`${isEditing ? "更新失败" : "添加失败"}: ${error.message}`, "error");
  } finally {
    saveBtn.disabled = false;
    analyzeBtn.disabled = false;
    cancelEditBtn.disabled = false;
  }
});

cancelEditBtn.addEventListener("click", () => {
  resetForm();
  setFormStatus("已退出编辑模式。");
});

logoutBtn.addEventListener("click", async () => {
  logoutBtn.disabled = true;
  try {
    await fetchJson("/api/auth/logout", { method: "POST" });
  } catch {
    // Ignore logout errors and force a redirect to the login page.
  } finally {
    window.location.href = "/login";
  }
});

analyzeBtn.addEventListener("click", async () => {
  analyzeBtn.disabled = true;
  try {
    await requestRepoAnalysis({ auto: false });
  } catch (error) {
    setFormStatus(`分析失败: ${error.message}`, "error");
  } finally {
    analyzeBtn.disabled = false;
  }
});

repoInput.addEventListener("input", handleRepoIdentityChange);
branchInput.addEventListener("input", handleRepoIdentityChange);
repoInput.addEventListener("blur", scheduleAutoAnalysis);
branchInput.addEventListener("blur", scheduleAutoAnalysis);

repoListEl.addEventListener("click", async (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) {
    return;
  }

  const editButton = target.closest("button[data-edit-id]");
  if (editButton) {
    const id = editButton.getAttribute("data-edit-id");
    if (!id) {
      return;
    }

    try {
      setFormStatus("正在载入当前变量配置...", "loading");
      const repo = await loadRepoDetail(id);
      setEditMode(repo);
      setFormStatus(`正在编辑: ${repo.repoUrl}`, "success");
      repoForm.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      setFormStatus(`载入失败: ${error.message}`, "error");
    }
    return;
  }

  const removeButton = target.closest("button[data-remove-id]");
  if (!removeButton) {
    return;
  }

  const id = removeButton.getAttribute("data-remove-id");
  if (!id) {
    return;
  }

  try {
    await deleteRepo(id);
    if (editingRepoId === id) {
      resetForm();
    }
    setFormStatus("仓库已移除", "success");
    await refreshStatus();
  } catch (error) {
    setFormStatus(`删除失败: ${error.message}`, "error");
  }
});

async function init() {
  resetForm();
  await refreshAuthStatus();
  setFormStatus("系统已启动，自动轮询中。");
  await poll();
  setInterval(poll, POLL_INTERVAL_MS);
}

init();
