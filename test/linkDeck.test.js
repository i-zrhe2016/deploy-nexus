const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildLinkDeckSitePayload,
  choosePrimaryAccessUrl,
  syncLinkDeckSiteRegistration
} = require("../linkDeck");

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return payload === undefined ? "" : JSON.stringify(payload);
    }
  };
}

test("choosePrimaryAccessUrl prefers https and then http", () => {
  const result = choosePrimaryAccessUrl([
    { url: "http://example.com:3000", hostPort: "3000" },
    { url: "http://example.com", hostPort: "80" },
    { url: "https://example.com", hostPort: "443" }
  ]);

  assert.equal(result.url, "https://example.com");
});

test("buildLinkDeckSitePayload derives repo name and branch suffix", () => {
  const payload = buildLinkDeckSitePayload(
    {
      repoUrl: "https://github.com/i-zrhe2016/deploy-nexus.git",
      branch: "release"
    },
    { url: "https://deploy.example.com" },
    "Deploy Nexus"
  );

  assert.deepEqual(payload, {
    name: "deploy-nexus (release)",
    url: "https://deploy.example.com",
    category: "Deploy Nexus"
  });
});

test("syncLinkDeckSiteRegistration skips duplicate urls", async () => {
  const calls = [];
  const result = await syncLinkDeckSiteRegistration({
    baseUrl: "https://deck.example.com",
    site: {
      name: "deploy-nexus",
      url: "https://deploy.example.com",
      category: "Deploy Nexus"
    },
    retries: 1,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      return jsonResponse(200, [
        {
          id: "1",
          name: "deploy-nexus",
          url: "https://deploy.example.com",
          category: "Deploy Nexus"
        }
      ]);
    }
  });

  assert.equal(result.status, "skipped");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.method, "GET");
});

test("syncLinkDeckSiteRegistration replaces stale entries with the same name", async () => {
  const calls = [];
  let step = 0;

  const result = await syncLinkDeckSiteRegistration({
    baseUrl: "https://deck.example.com",
    site: {
      name: "deploy-nexus",
      url: "https://deploy.example.com",
      category: "Deploy Nexus"
    },
    retries: 1,
    fetchImpl: async (url, options = {}) => {
      calls.push({ url, options });
      step += 1;

      if (step === 1) {
        return jsonResponse(200, [
          {
            id: "stale-id",
            name: "deploy-nexus",
            url: "https://old.example.com",
            category: "Deploy Nexus"
          }
        ]);
      }

      if (step === 2) {
        return jsonResponse(204);
      }

      if (step === 3) {
        return jsonResponse(201, {
          id: "fresh-id",
          name: "deploy-nexus",
          url: "https://deploy.example.com",
          category: "Deploy Nexus"
        });
      }

      throw new Error("unexpected fetch call");
    }
  });

  assert.equal(result.status, "updated");
  assert.equal(calls[1].options.method, "DELETE");
  assert.equal(calls[2].options.method, "POST");
});
