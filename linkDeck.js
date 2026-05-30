function normalizeText(value) {
  const text = String(value || "").trim();
  return text || "";
}

function compareText(left, right) {
  return normalizeText(left).toLowerCase() === normalizeText(right).toLowerCase();
}

function parsePort(value) {
  const port = Number(String(value || "").trim());
  return Number.isFinite(port) ? port : Number.MAX_SAFE_INTEGER;
}

function choosePrimaryAccessUrl(accessUrls) {
  const candidates = Array.isArray(accessUrls)
    ? accessUrls.filter((entry) => entry && normalizeText(entry.url))
    : [];

  if (candidates.length === 0) {
    return null;
  }

  const ranked = [...candidates].sort((left, right) => {
    const leftPort = normalizeText(left.hostPort);
    const rightPort = normalizeText(right.hostPort);
    const leftRank = leftPort === "443" ? 0 : leftPort === "80" ? 1 : 2;
    const rightRank = rightPort === "443" ? 0 : rightPort === "80" ? 1 : 2;
    if (leftRank !== rightRank) {
      return leftRank - rightRank;
    }

    return parsePort(leftPort) - parsePort(rightPort);
  });

  return ranked[0] || null;
}

function deriveRepoName(repo) {
  const repoUrl = normalizeText(repo?.repoUrl);
  let repoName = "service";

  try {
    const parsed = new URL(repoUrl);
    const parts = parsed.pathname.replace(/\/+$/g, "").replace(/\.git$/i, "").split("/").filter(Boolean);
    repoName = parts[parts.length - 1] || repoName;
  } catch {
    const parts = repoUrl.replace(/\/+$/g, "").replace(/\.git$/i, "").split("/").filter(Boolean);
    repoName = parts[parts.length - 1] || repoName;
  }

  const branch = normalizeText(repo?.branch);
  if (branch && branch !== "main") {
    return `${repoName} (${branch})`;
  }

  return repoName;
}

function buildLinkDeckSitePayload(repo, accessUrl, category) {
  return {
    name: deriveRepoName(repo),
    url: normalizeText(accessUrl?.url),
    category: normalizeText(category) || null
  };
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestLinkDeck(fetchImpl, url, options, timeoutMs) {
  const response = await fetchImpl(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  const payload = text ? JSON.parse(text) : null;

  if (!response.ok) {
    const error = new Error(payload?.error || `${options?.method || "GET"} ${url} failed with status ${response.status}`);
    error.status = response.status;
    throw error;
  }

  return payload;
}

async function syncLinkDeckSiteRegistration({
  fetchImpl,
  baseUrl,
  site,
  timeoutMs = 5000,
  retries = 3
}) {
  const safeFetch = fetchImpl || fetch;
  const safeBaseUrl = normalizeText(baseUrl).replace(/\/+$/g, "");
  const safeSite = {
    name: normalizeText(site?.name),
    url: normalizeText(site?.url),
    category: normalizeText(site?.category) || null
  };

  if (!safeBaseUrl) {
    throw new Error("link-deck base URL is required");
  }
  if (!safeSite.name || !safeSite.url) {
    throw new Error("link-deck site payload is incomplete");
  }

  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const sites = await requestLinkDeck(safeFetch, `${safeBaseUrl}/api/sites`, { method: "GET" }, timeoutMs);
      const existingByUrl = Array.isArray(sites)
        ? sites.find((entry) => compareText(entry?.url, safeSite.url))
        : null;
      if (existingByUrl) {
        return { status: "skipped", site: existingByUrl };
      }

      const existingByName = Array.isArray(sites)
        ? sites.find(
            (entry) => compareText(entry?.name, safeSite.name) && compareText(entry?.category, safeSite.category)
          )
        : null;

      if (existingByName?.id) {
        await requestLinkDeck(
          safeFetch,
          `${safeBaseUrl}/api/sites/${existingByName.id}`,
          { method: "DELETE" },
          timeoutMs
        );
      }

      try {
        const createdSite = await requestLinkDeck(
          safeFetch,
          `${safeBaseUrl}/api/sites`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify(safeSite)
          },
          timeoutMs
        );

        return { status: existingByName ? "updated" : "created", site: createdSite || safeSite };
      } catch (error) {
        if (error.status === 409) {
          return { status: "skipped", site: safeSite };
        }
        throw error;
      }
    } catch (error) {
      lastError = error;
      if (attempt >= retries) {
        break;
      }
      await sleep(400 * attempt);
    }
  }

  throw lastError || new Error("link-deck registration failed");
}

module.exports = {
  buildLinkDeckSitePayload,
  choosePrimaryAccessUrl,
  syncLinkDeckSiteRegistration
};
