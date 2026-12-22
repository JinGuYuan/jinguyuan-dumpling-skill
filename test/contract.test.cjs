"use strict";

const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "scripts", "jgy.cjs");
const SKILL_JSON_PATH = path.join(REPO_ROOT, "skill.json");
const SKILL_MD_PATH = path.join(REPO_ROOT, "SKILL.md");
const API_REF_PATH = path.join(REPO_ROOT, "references", "api-reference.md");

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, "SKILL.md must begin with YAML frontmatter");
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.+?)\s*$/);
    if (!kv) continue;
    let value = kv[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    fields[kv[1]] = value;
  }
  return fields;
}

function extractDocumentedCapabilities(markdown) {
  const sectionMatch = markdown.match(/##\s+能力清单([\s\S]*?)(?:\r?\n##\s+|$)/);
  assert.ok(sectionMatch, "references/api-reference.md must contain a '## 能力清单' section");
  const capabilities = [];
  for (const line of sectionMatch[1].split(/\r?\n/)) {
    const row = line.match(/^\|\s*`([^`]+)`\s*\|\s*(GET|POST)\s*\|/);
    if (row) {
      capabilities.push({ name: row[1].trim(), method: row[2].trim() });
    }
  }
  return capabilities;
}

function extractBundledCapabilities(bundleSource) {
  const setMatch = bundleSource.match(/PUBLIC_CAPABILITIES\s*=\s*(?:\/\*[\s\S]*?\*\/\s*)?new Set\(\[([\s\S]*?)\]\)/);
  assert.ok(setMatch, "scripts/jgy.cjs must define PUBLIC_CAPABILITIES Set");
  const capabilities = [];
  const literalRe = /["']([^"']+)["']/g;
  let m;
  while ((m = literalRe.exec(setMatch[1])) !== null) {
    capabilities.push(m[1]);
  }
  return capabilities;
}

function buildIsolatedEnv(baseUrl, extraEnv = {}) {
  const env = { ...process.env };
  for (const key of [
    "JGY_BASE_URL",
    "JGY_ALLOWED_HOSTS",
    "JGY_TIMEOUT_MS",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
  ]) {
    delete env[key];
  }
  env.JGY_BASE_URL = baseUrl;
  env.JGY_TIMEOUT_MS = "3000";
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  return { ...env, ...extraEnv };
}

function runCli(args, { baseUrl, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: buildIsolatedEnv(baseUrl, env),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 10000);

    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`CLI timed out for args ${JSON.stringify(args)}`));
        return;
      }
      try {
        assert.equal(signal, null, `CLI terminated by signal: ${signal}`);
        const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        assert.ok(stdout.length > 0, `Expected JSON on stdout for args ${JSON.stringify(args)}, stderr=${stderr}`);
        let json;
        try {
          json = JSON.parse(stdout);
        } catch (err) {
          assert.fail(`CLI stdout is not valid single JSON object: ${stdout}\nError: ${err.message}`);
        }
        resolve({ status: code, stdout, stderr, json });
      } catch (err) {
        reject(err);
      }
    });
  });
}

describe("Skill metadata and version contract", () => {
  it("keeps skill.json and SKILL.md frontmatter version and name in sync", () => {
    const skillJson = JSON.parse(fs.readFileSync(SKILL_JSON_PATH, "utf8"));
    const skillMd = fs.readFileSync(SKILL_MD_PATH, "utf8");
    const frontmatter = parseFrontmatter(skillMd);

    assert.match(skillJson.version, SEMVER_RE, `skill.json version must be valid SemVer: ${skillJson.version}`);
    assert.match(frontmatter.version, SEMVER_RE, `SKILL.md version must be valid SemVer: ${frontmatter.version}`);
    assert.equal(
      frontmatter.version,
      skillJson.version,
      "SKILL.md frontmatter version must match skill.json version"
    );

    assert.equal(typeof skillJson.name, "string");
    assert.ok(skillJson.name.length > 0, "skill.json name must be non-empty");
    assert.equal(
      frontmatter.name,
      skillJson.name,
      "SKILL.md frontmatter name must match skill.json name"
    );

    assert.equal(typeof skillJson.description, "string");
    assert.ok(skillJson.description.trim().length > 0, "skill.json description must be non-empty");
    assert.equal(typeof frontmatter.description, "string");
    assert.ok(frontmatter.description.trim().length > 0, "SKILL.md frontmatter description must be non-empty");
    assert.ok(Array.isArray(skillJson.keywords) && skillJson.keywords.length > 0, "skill.json keywords must be non-empty");
  });

  it("ensures all reference documents indexed by SKILL.md exist", () => {
    const skillMd = fs.readFileSync(SKILL_MD_PATH, "utf8");
    const refLinks = new Set();
    const linkRe = /\((references\/[A-Za-z0-9._-]+\.md)\)/g;
    let m;
    while ((m = linkRe.exec(skillMd)) !== null) {
      refLinks.add(m[1]);
    }
    assert.ok(refLinks.size > 0, "SKILL.md should link to reference documents");
    for (const relPath of refLinks) {
      const fullPath = path.join(REPO_ROOT, relPath);
      assert.ok(fs.existsSync(fullPath), `Referenced document missing: ${relPath}`);
    }
  });
});

describe("Capability allowlist contract (static sync)", () => {
  it("matches PUBLIC_CAPABILITIES in scripts/jgy.cjs with references/api-reference.md bidirectionally", () => {
    const apiRef = fs.readFileSync(API_REF_PATH, "utf8");
    const bundleSource = fs.readFileSync(CLI_PATH, "utf8");

    const docEntries = extractDocumentedCapabilities(apiRef);
    const docCaps = docEntries.map((entry) => entry.name);
    const bundledCaps = extractBundledCapabilities(bundleSource);

    assert.ok(docCaps.length > 0, "Documented capability list must not be empty");
    assert.equal(new Set(docCaps).size, docCaps.length, "Documented capability list must not contain duplicates");
    assert.equal(new Set(bundledCaps).size, bundledCaps.length, "PUBLIC_CAPABILITIES must not contain duplicates");

    assert.deepEqual(
      [...bundledCaps].sort(),
      [...docCaps].sort(),
      "PUBLIC_CAPABILITIES in scripts/jgy.cjs must exactly match references/api-reference.md"
    );
  });
});

describe("CLI black-box contract, capability gating, and redaction (offline mock server)", () => {
  let server;
  let baseUrl;
  let recordedRequests = [];
  let responseHandler = null;

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        recordedRequests.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: rawBody,
        });

        if (responseHandler) {
          responseHandler(req, res, rawBody);
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ mocked: true, method: req.method, path: req.url }));
      });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (!server) return;
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    recordedRequests = [];
    responseHandler = null;
  });

  it("returns structured HELP JSON for --help, -h, and bare invocation without network calls", async () => {
    for (const args of [["--help"], ["-h"], []]) {
      const res = await runCli(args, { baseUrl });
      assert.equal(res.status, 0);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.code, "HELP");
      assert.ok(Array.isArray(res.json.data && res.json.data.commands));
      assert.deepEqual(res.json.data.commands, [
        "call <capability> [--args JSON]",
        "queue <command ...>",
      ]);
    }
    assert.equal(recordedRequests.length, 0);
  });

  it("returns structured HELP JSON for queue --help and rejects unknown queue subcommands", async () => {
    const helpRes = await runCli(["queue", "--help"], { baseUrl });
    assert.equal(helpRes.status, 0);
    assert.equal(helpRes.json.ok, true);
    assert.equal(helpRes.json.code, "HELP");
    assert.equal(helpRes.json.data.nodeRequirement, ">=18");

    const invalidRes = await runCli(["queue", "nonexistent-subcommand"], { baseUrl });
    assert.equal(invalidRes.status, 1);
    assert.equal(invalidRes.json.ok, false);
    assert.equal(invalidRes.json.code, "INVALID_ARGUMENTS");
    assert.equal(recordedRequests.length, 0);
  });

  it("refuses real queue take-number and order-cancel without --confirm before any auth or network call", async () => {
    const takeRes = await runCli(
      ["queue", "take-number", "4211342", "--people-count", "2", "--table-type-id", "1"],
      { baseUrl }
    );
    assert.equal(takeRes.status, 1);
    assert.equal(takeRes.json.ok, false);
    assert.equal(takeRes.json.code, "CONFIRM_REQUIRED");
    assert.equal(takeRes.json.data && takeRes.json.data.requiredFlag, "--confirm");

    const cancelRes = await runCli(["queue", "order-cancel", "4211342"], { baseUrl });
    assert.equal(cancelRes.status, 1);
    assert.equal(cancelRes.json.ok, false);
    assert.equal(cancelRes.json.code, "CONFIRM_REQUIRED");
    assert.equal(cancelRes.json.data && cancelRes.json.data.requiredFlag, "--confirm");

    assert.equal(recordedRequests.length, 0);
  });

  it("rejects unknown commands, missing capability, and malformed --args JSON before making any request", async () => {
    const cases = [
      ["frobnicate"],
      ["status"],
      ["call"],
      ["call", "queue/query", "--args", "{not-json"],
      ["call", "queue/query", "--args", "[1,2"],
      ["call", "shop-basics", "--args", "undefined"],
    ];

    for (const args of cases) {
      const res = await runCli(args, { baseUrl });
      assert.equal(res.json.ok, false, `Expected ok:false for ${JSON.stringify(args)}`);
      assert.equal(
        res.json.error && res.json.error.code,
        "invalid_command",
        `Expected invalid_command for ${JSON.stringify(args)}, got ${res.stdout}`
      );
      assert.equal(typeof res.json.error.message, "string");
      assert.ok(res.json.error.message.length > 0);
    }
    assert.equal(recordedRequests.length, 0, "Invalid commands must not trigger outbound HTTP requests");
  });

  it("accepts every capability documented in references/api-reference.md and forwards expected HTTP method and path", async () => {
    const docEntries = extractDocumentedCapabilities(fs.readFileSync(API_REF_PATH, "utf8"));

    for (const entry of docEntries) {
      recordedRequests = [];
      const args =
        entry.method === "POST"
          ? ["call", entry.name, "--args", JSON.stringify({ shop: "beiyou" })]
          : ["call", entry.name];
      const res = await runCli(args, { baseUrl });

      assert.equal(res.status, 0, `Capability ${entry.name} should succeed against local mock`);
      assert.equal(res.json.ok, true, `Capability ${entry.name} returned error: ${res.stdout}`);
      assert.equal(recordedRequests.length, 1, `Capability ${entry.name} should issue exactly 1 HTTP request`);
      assert.equal(recordedRequests[0].method, entry.method);
      assert.equal(recordedRequests[0].url, `/api/v1/${entry.name}`);
      if (entry.method === "POST") {
        assert.deepEqual(JSON.parse(recordedRequests[0].body), { shop: "beiyou" });
      }
    }
  });

  it("accepts valid recipes?recipe_id=<id> queries including boundary lengths", async () => {
    const validIds = [
      "a",
      "pork_cabbage-01",
      "Recipe_2026-AZ",
      "a".repeat(80),
    ];

    for (const id of validIds) {
      recordedRequests = [];
      const res = await runCli(["call", `recipes?recipe_id=${id}`], { baseUrl });
      assert.equal(res.status, 0);
      assert.equal(res.json.ok, true, `Expected valid recipe_id '${id}' to be accepted`);
      assert.equal(recordedRequests.length, 1);
      assert.equal(recordedRequests[0].method, "GET");
      assert.equal(recordedRequests[0].url, `/api/v1/recipes?recipe_id=${id}`);
    }
  });

  it("blocks invalid recipes query params, query strings on non-recipes, path traversal, and unknown capabilities", async () => {
    const blockedCapabilities = [
      // recipes invalid query parameters
      "recipes?recipe_id=",
      "recipes?recipe_id=bad/path",
      "recipes?recipe_id=../etc/passwd",
      "recipes?recipe_id=bad.dot",
      "recipes?recipe_id=饺子",
      "recipes?recipe_id=a%20b",
      "recipes?recipe_id=a%2fb",
      `recipes?recipe_id=${"a".repeat(81)}`,
      "recipes?recipe_id=valid&extra=1",
      "recipes?other=1",
      // non-recipes with query string
      "shop-basics?foo=1",
      "shop-basics?recipe_id=abc",
      "news?limit=5",
      "queue/query?shop=beiyou",
      // path traversal, absolute paths, URL / fragment injection
      "../shop-basics",
      "..\\shop-basics",
      "shop-basics/..",
      "queue/../shop-basics",
      "%2e%2e/shop-basics",
      "..%2fshop-basics",
      "/shop-basics",
      "/api/v1/shop-basics",
      "//evil.example/shop-basics",
      "https://evil.example/api/v1/shop-basics",
      "shop-basics#fragment",
      // unknown or non-public capabilities
      "nope",
      "authenticated-test",
      "admin/config",
    ];

    for (const cap of blockedCapabilities) {
      const res = await runCli(["call", cap], { baseUrl });
      assert.equal(res.json.ok, false, `Capability '${cap}' must be rejected`);
      assert.equal(
        res.json.error && res.json.error.code,
        "unsupported_capability",
        `Capability '${cap}' should return unsupported_capability, got ${res.stdout}`
      );
    }
    assert.equal(recordedRequests.length, 0, "Blocked capabilities must be rejected before any HTTP request");
  });

  it("enforces HTTPS for non-loopback endpoints without issuing network requests", async () => {
    const res = await runCli(["call", "shop-basics"], { baseUrl: "http://example.invalid" });
    assert.equal(res.status, 1);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error && res.json.error.code, "unexpected_error");
    assert.equal(recordedRequests.length, 0);
  });

  it("handles upstream HTTP errors cleanly without leaking raw upstream secrets", async () => {
    responseHandler = (_req, res) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ secret: "must-not-leak-500", phone: "13812345678" }));
    };

    const res = await runCli(["call", "shop-basics"], { baseUrl });
    assert.equal(recordedRequests.length, 1);
    assert.equal(res.status, 1);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error && res.json.error.code, "unexpected_error");
    assert.ok(!res.stdout.includes("must-not-leak-500"));
    assert.ok(!res.stdout.includes("13812345678"));
  });

  it("redacts phone numbers, Bearer tokens, sensitive keys, and OTP codes in emitted CLI JSON", async () => {
    const fakePayload = {
      contact: "门店电话 13812345678，备用 19987654321，座机 010-62280001，门店ID 1756895741，超长数字 138999988887",
      authHint: "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload",
      lowercaseBearer: "use bearer abcdef1234567890 here",
      shortBearer: "Bearer short",
      access_token: "tok_live_secret_value",
      refresh_token: "ref_live_secret_value",
      authorization: "Bearer raw_header_secret_12345",
      cookie: "session=secret_cookie_val",
      password: "my-secret-password",
      secret: "top-secret-key",
      credential: { nested: "cred-val" },
      api_key: "ak_1234567890",
      "api-key": "ak_hyphen_123456",
      verification: "998877",
      otp: "654321",
      code: "123456",
      sms_code: "4829",
      verify_code: "12345678",
      specialDay: {
        code: "dongzhi",
        name: "冬至",
      },
      status_code: "200",
      order_code: "900112233",
      nested: [
        {
          note: "联系 13900001111 或 Bearer NestedToken12345678",
          token: "nested-token-val",
          login_code: "8080",
        },
      ],
    };

    responseHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(fakePayload));
    };

    const res = await runCli(["call", "shop-basics"], { baseUrl });
    assert.equal(recordedRequests.length, 1);
    assert.equal(res.status, 0);
    assert.equal(res.json.ok, true);
    const data = res.json.data;

    // Phone numbers masked; non-mobile numbers preserved
    assert.equal(
      data.contact,
      "门店电话 138****5678，备用 199****4321，座机 010-62280001，门店ID 1756895741，超长数字 138999988887"
    );

    // Bearer tokens redacted (case-insensitive, >=12 token chars); short word preserved
    assert.equal(data.authHint, "Authorization: Bearer [redacted]");
    assert.equal(data.lowercaseBearer, "use bearer [redacted] here");
    assert.equal(data.shortBearer, "Bearer short");

    // Sensitive keys fully redacted
    for (const key of [
      "access_token",
      "refresh_token",
      "authorization",
      "cookie",
      "password",
      "secret",
      "credential",
      "api_key",
      "api-key",
      "verification",
      "otp",
    ]) {
      assert.equal(data[key], "[redacted]", `Key '${key}' must be redacted`);
    }

    // OTP-like 4-8 digit *_code values redacted; non-OTP code values preserved
    assert.equal(data.code, "[redacted]");
    assert.equal(data.sms_code, "[redacted]");
    assert.equal(data.verify_code, "[redacted]");
    assert.deepEqual(data.specialDay, { code: "dongzhi", name: "冬至" });
    assert.equal(data.status_code, "200");
    assert.equal(data.order_code, "900112233");

    // Deeply nested arrays/objects redacted
    assert.equal(data.nested[0].note, "联系 139****1111 或 Bearer [redacted]");
    assert.equal(data.nested[0].token, "[redacted]");
    assert.equal(data.nested[0].login_code, "[redacted]");

    // Raw stdout must not leak any secret values
    for (const secret of [
      "13812345678",
      "19987654321",
      "13900001111",
      "eyJhbGciOiJIUzI1NiJ9.supersecretpayload",
      "abcdef1234567890",
      "NestedToken12345678",
      "tok_live_secret_value",
      "ref_live_secret_value",
      "secret_cookie_val",
      "my-secret-password",
      "top-secret-key",
      "cred-val",
      "ak_1234567890",
      "ak_hyphen_123456",
      "998877",
      "654321",
      "123456",
      "4829",
      "12345678",
      "nested-token-val",
      "8080",
    ]) {
      assert.ok(!res.stdout.includes(secret), `Raw stdout must not leak '${secret}'`);
    }
  });
});
