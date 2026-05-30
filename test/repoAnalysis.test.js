const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");

const { analyzeRepoConfig, collectRepoAnalysisContext } = require("../repoAnalysis");

async function withTempRepo(files, callback) {
  const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "deploy-nexus-analysis-test-"));

  try {
    for (const [relativePath, content] of Object.entries(files)) {
      const absolutePath = path.join(repoDir, relativePath);
      await fs.mkdir(path.dirname(absolutePath), { recursive: true });
      await fs.writeFile(absolutePath, content, "utf8");
    }

    await callback(repoDir);
  } finally {
    await fs.rm(repoDir, { recursive: true, force: true });
  }
}

test("collectRepoAnalysisContext extracts env candidates from compose, env samples and code", async () => {
  await withTempRepo(
    {
      "compose.yml": `
services:
  app:
    image: test
    environment:
      - API_BASE_URL=\${API_BASE_URL:-https://api.example.com}
      - APP_SECRET=\${APP_SECRET}
      - PORT=\${PORT:-3000}
`,
      ".env.example": "DATABASE_URL=postgres://postgres:postgres@db:5432/app\nAPP_SECRET=\n",
      "src/server.js": "const key = process.env.OPENAI_API_KEY;\n"
    },
    async (repoDir) => {
      const context = await collectRepoAnalysisContext(repoDir);
      const byKey = new Map(context.envCandidates.map((entry) => [entry.key, entry]));

      assert.equal(byKey.get("PORT").suggestedValue, "3000");
      assert.equal(byKey.get("API_BASE_URL").suggestedValue, "https://api.example.com");
      assert.equal(byKey.get("DATABASE_URL").suggestedValue, "postgres://postgres:postgres@db:5432/app");
      assert.equal(byKey.get("APP_SECRET").suggestedValue, "");
      assert.equal(byKey.get("OPENAI_API_KEY").suggestedValue, "");
      assert.ok(context.sourceFiles.includes("compose.yml"));
      assert.ok(context.sourceFiles.includes(".env.example"));
    }
  );
});

test("analyzeRepoConfig falls back to heuristic mode when AI is not configured", async () => {
  await withTempRepo(
    {
      "Dockerfile": "ARG PORT\nENV HOST=0.0.0.0\n",
      "README.md": "Run with PORT and APP_URL configured."
    },
    async (repoDir) => {
      const result = await analyzeRepoConfig({
        repoUrl: "https://github.com/example/app.git",
        branch: "main",
        repoDir,
        aiConfig: {}
      });

      assert.equal(result.mode, "heuristic");
      assert.match(result.envText, /PORT=3000/);
      assert.match(result.envText, /HOST=0\.0\.0\.0/);
      assert.ok(result.variables.length >= 2);
    }
  );
});

test("collectRepoAnalysisContext ignores non-deployment shell scripts and lowercase comparisons", async () => {
  await withTempRepo(
    {
      "server.js": 'if (a === 10 || protocol === "https") { return `${AUTH_COOKIE_NAME}`; }\n',
      "scripts/install.sh": 'TARGET_USER=${SUDO_USER:-}\nID_LIKE=${ID_LIKE:-}\n',
      ".env.example": "APP_SECRET=\n"
    },
    async (repoDir) => {
      const context = await collectRepoAnalysisContext(repoDir);
      const keys = context.envCandidates.map((entry) => entry.key);

      assert.deepEqual(keys, ["APP_SECRET"]);
      assert.deepEqual(context.sourceFiles, [".env.example"]);
    }
  );
});

test("analyzeRepoConfig uses AI result and preserves fallback candidates", async () => {
  await withTempRepo(
    {
      ".env.sample": "PORT=3000\nAPP_SECRET=\n"
    },
    async (repoDir) => {
      const result = await analyzeRepoConfig({
        repoUrl: "https://github.com/example/app.git",
        branch: "main",
        repoDir,
        aiConfig: {
          baseUrl: "https://api.openai.com/v1",
          apiKey: "test-key",
          model: "gpt-4.1-mini",
          timeoutMs: 30000
        },
        fetchImpl: async () => ({
          ok: true,
          async json() {
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "AI summary",
                      envText: "PORT=8080\nAPP_SECRET=\n",
                      variables: [
                        { key: "PORT", suggestedValue: "8080", required: false, reason: "compose default" }
                      ],
                      notes: ["from AI"],
                      warnings: []
                    })
                  }
                }
              ]
            };
          }
        })
      });

      assert.equal(result.mode, "ai");
      assert.equal(result.summary, "AI summary");
      assert.match(result.envText, /PORT=8080/);
      assert.ok(result.variables.some((entry) => entry.key === "APP_SECRET"));
      assert.ok(result.notes.includes("from AI"));
    }
  );
});
