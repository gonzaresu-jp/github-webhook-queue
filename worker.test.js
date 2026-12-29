import test from "node:test";
import assert from "node:assert/strict";
import worker, { QueueDurableObject } from "./worker.js";

const TEST_WEBHOOK_SECRET = "dummy-webhook-secret-for-tests-only";
const TEST_QUEUE_TOKEN = "dummy-queue-token-for-tests-only";
const ALLOWED_REPO = "example-org/example-repo";
const SECOND_ALLOWED_REPO = "example-org/another-repo";
const TEST_ALLOWED_REPOS = [
  "example-org/example-repo",
  "example-org/another-repo",
  "example-org/third.repo",
  "example-org/MixedCaseRepo",
].join(", ");

const MAX_BODY_BYTES = 512 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * DAY_MS;

function cloneValue(value) {
  return value === undefined ? undefined : structuredClone(value);
}

/**
 * In-memory mock of Cloudflare Durable Object storage (SQLite-backed KV API)
 * plus blockConcurrencyWhile, optional async latency (to expose races if serialization fails),
 * and an injectable clock for deterministic TTL/rate-limit testing.
 */
function createMockStorage({ initial = {}, asyncDelayMs = 0 } = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) {
    store.set(k, cloneValue(v));
  }

  const stats = {
    getCount: 0,
    putCount: 0,
    deleteCount: 0,
    listCount: 0,
    blockConcurrencyCount: 0,
  };

  async function maybeYield() {
    if (asyncDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, asyncDelayMs));
    } else {
      await Promise.resolve();
    }
  }

  const storage = {
    store,
    stats,
    async get(keyOrKeys) {
      stats.getCount += 1;
      await maybeYield();
      if (Array.isArray(keyOrKeys)) {
        const result = new Map();
        for (const key of keyOrKeys) {
          if (store.has(key)) {
            result.set(key, cloneValue(store.get(key)));
          }
        }
        return result;
      }
      return store.has(keyOrKeys) ? cloneValue(store.get(keyOrKeys)) : undefined;
    },
    async put(keyOrEntries, value) {
      stats.putCount += 1;
      await maybeYield();
      if (typeof keyOrEntries === "string") {
        store.set(keyOrEntries, cloneValue(value));
        return;
      }
      for (const [k, v] of Object.entries(keyOrEntries)) {
        store.set(k, cloneValue(v));
      }
    },
    async delete(keyOrKeys) {
      stats.deleteCount += 1;
      await maybeYield();
      if (Array.isArray(keyOrKeys)) {
        let deleted = 0;
        for (const key of keyOrKeys) {
          if (store.delete(key)) {
            deleted += 1;
          }
        }
        return deleted;
      }
      return store.delete(keyOrKeys);
    },
    async list({ prefix, start, startAfter, end, reverse = false, limit } = {}) {
      stats.listCount += 1;
      await maybeYield();
      let keys = Array.from(store.keys()).sort();
      if (prefix !== undefined) {
        keys = keys.filter((k) => k.startsWith(prefix));
      }
      if (start !== undefined) {
        keys = keys.filter((k) => k >= start);
      }
      if (startAfter !== undefined) {
        keys = keys.filter((k) => k > startAfter);
      }
      if (end !== undefined) {
        keys = keys.filter((k) => k < end);
      }
      if (reverse) {
        keys.reverse();
      }
      if (limit !== undefined) {
        keys = keys.slice(0, limit);
      }
      const result = new Map();
      for (const k of keys) {
        result.set(k, cloneValue(store.get(k)));
      }
      return result;
    },
  };

  return storage;
}

function createMockDO({
  initial = {},
  asyncDelayMs = 0,
  startTimeMs = Date.parse("2026-12-30T00:00:00.000Z"),
} = {}) {
  let currentTimeMs = startTimeMs;
  const instances = new Map();
  const storages = new Map();
  const namesUsed = [];

  function getOrCreateInstance(idStr) {
    if (!instances.has(idStr)) {
      const storage = createMockStorage({ initial, asyncDelayMs });
      let gate = Promise.resolve();
      const ctx = {
        storage,
        async blockConcurrencyWhile(callback) {
          storage.stats.blockConcurrencyCount += 1;
          const prev = gate;
          let release;
          gate = new Promise((resolve) => {
            release = resolve;
          });
          await prev;
          try {
            return await callback();
          } finally {
            release();
          }
        },
      };
      const instance = new QueueDurableObject(ctx, {}, { now: () => currentTimeMs });
      instances.set(idStr, instance);
      storages.set(idStr, storage);
    }
    return instances.get(idStr);
  }

  // Eagerly create the default instance so tests can inspect storage even before requests.
  getOrCreateInstance("name:default");

  return {
    namesUsed,
    get storage() {
      return storages.get("name:default");
    },
    get store() {
      return storages.get("name:default").store;
    },
    get stats() {
      return storages.get("name:default").stats;
    },
    now() {
      return currentTimeMs;
    },
    setTime(ms) {
      currentTimeMs = ms;
    },
    advanceTime(deltaMs) {
      currentTimeMs += deltaMs;
    },
    getStoredEvents() {
      const events = [];
      const keys = Array.from(storages.get("name:default").store.keys())
        .filter((k) => k.startsWith("ev:"))
        .sort();
      for (const k of keys) {
        events.push(storages.get("name:default").store.get(k));
      }
      return events;
    },
    getRawStorageSnapshot() {
      return JSON.stringify(
        Object.fromEntries(storages.get("name:default").store.entries()),
      );
    },
    idFromName(name) {
      namesUsed.push(name);
      return { toString: () => `name:${name}`, name };
    },
    get(id) {
      const key = typeof id === "string" ? id : id.toString();
      const instance = getOrCreateInstance(key);
      return {
        fetch(request) {
          return instance.fetch(request);
        },
      };
    },
  };
}

function createEnv(overrides = {}, doOptions = {}) {
  const queueDo = overrides.QUEUE_DO ?? createMockDO(doOptions);
  return {
    QUEUE_DO: queueDo,
    GITHUB_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    QUEUE_TOKEN: TEST_QUEUE_TOKEN,
    ALLOWED_REPOS: TEST_ALLOWED_REPOS,
    ...overrides,
  };
}

async function signBytes(bodyBytes, secret = TEST_WEBHOOK_SECRET) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await crypto.subtle.sign("HMAC", key, bodyBytes);
  const hex = Array.from(new Uint8Array(sigBuffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

async function signBody(bodyString, secret = TEST_WEBHOOK_SECRET) {
  return signBytes(new TextEncoder().encode(bodyString), secret);
}

async function makeWebhookRequest({
  payload,
  rawBody,
  rawBodyBytes,
  event = "issues",
  delivery = "deliv-1",
  signature,
  secret = TEST_WEBHOOK_SECRET,
  method = "POST",
  path = "/webhook",
  extraHeaders = {},
} = {}) {
  const body =
    rawBodyBytes !== undefined
      ? rawBodyBytes
      : rawBody !== undefined
        ? rawBody
        : JSON.stringify(payload ?? {});
  const headers = new Headers({
    "content-type": "application/json",
    ...extraHeaders,
  });
  if (event !== null) {
    headers.set("X-GitHub-Event", event);
  }
  if (delivery !== null) {
    headers.set("X-GitHub-Delivery", delivery);
  }
  if (signature === undefined) {
    const sig =
      rawBodyBytes !== undefined
        ? await signBytes(rawBodyBytes, secret)
        : await signBody(body, secret);
    headers.set("X-Hub-Signature-256", sig);
  } else if (signature !== null) {
    headers.set("X-Hub-Signature-256", signature);
  }

  return new Request(`https://example.workers.dev${path}`, {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : body,
  });
}

function makeQueueRequest({
  since,
  token = TEST_QUEUE_TOKEN,
  authHeader,
  method = "GET",
  path = "/queue",
} = {}) {
  const url = new URL(`https://example.workers.dev${path}`);
  if (since !== undefined) {
    url.searchParams.set("since", String(since));
  }
  const headers = new Headers();
  if (authHeader !== undefined) {
    if (authHeader !== null) {
      headers.set("Authorization", authHeader);
    }
  } else if (token !== null) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return new Request(url, { method, headers });
}

test("1. POST /webhook stores summarized event in DO with valid signature, truncates title to 120 chars, and excludes body", async () => {
  const env = createEnv();
  const longTitle = "あ".repeat(119) + "🚀" + "余分な文字列";
  const payload = {
    action: "opened",
    repository: {
      full_name: ALLOWED_REPO,
      html_url: `https://github.com/${ALLOWED_REPO}`,
    },
    pull_request: {
      number: 42,
      title: longTitle,
      body: "DO_NOT_STORE_THIS_BODY_CONTENT_12345",
      html_url: `https://github.com/${ALLOWED_REPO}/pull/42`,
    },
    sender: {
      login: "octocat",
    },
  };

  const req = await makeWebhookRequest({
    payload,
    event: "pull_request",
    delivery: "delivery-pr-42",
  });
  const res = await worker.fetch(req, env);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.deepEqual(await res.json(), { ok: true, seq: 1 });

  const snapshot = env.QUEUE_DO.getRawStorageSnapshot();
  assert.equal(snapshot.includes("DO_NOT_STORE_THIS_BODY_CONTENT_12345"), false);

  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].seq, 1);
  assert.match(stored[0].ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(stored[0].repo, ALLOWED_REPO);
  assert.equal(stored[0].event, "pull_request");
  assert.equal(stored[0].action, "opened");
  assert.equal(stored[0].number, 42);
  assert.equal(Array.from(stored[0].title).length, 120);
  assert.equal(stored[0].title, "あ".repeat(119) + "🚀");
  assert.equal(stored[0].url, `https://github.com/${ALLOWED_REPO}/pull/42`);
  assert.equal(stored[0].sender, "octocat");
  assert.equal("delivery" in stored[0], false);
  assert.deepEqual(env.QUEUE_DO.namesUsed, ["default"]);
});

test("1b. POST /webhook extracts fields across issue, issue_comment, release, discussion, push, workflow_run, workflow_job, check_run, and all allowlisted repos", async () => {
  const env = createEnv();
  const cases = [
    {
      repo: "example-org/example-repo",
      event: "issues",
      delivery: "d-issue",
      payload: {
        action: "opened",
        repository: { full_name: "example-org/example-repo" },
        issue: {
          number: 7,
          title: "Bug report",
          body: "Secret issue body",
          html_url: "https://github.com/example-org/example-repo/issues/7",
        },
        sender: { login: "alice" },
      },
      expected: {
        action: "opened",
        number: 7,
        title: "Bug report",
        url: "https://github.com/example-org/example-repo/issues/7",
        sender: "alice",
      },
    },
    {
      repo: "example-org/another-repo",
      event: "issue_comment",
      delivery: "d-comment",
      payload: {
        action: "created",
        repository: { full_name: "example-org/another-repo" },
        issue: {
          number: 10,
          title: "Window title",
          html_url: "https://github.com/example-org/another-repo/issues/10",
        },
        comment: {
          body: "Secret comment body",
          html_url:
            "https://github.com/example-org/another-repo/issues/10#issuecomment-99",
        },
        sender: { login: "bob" },
      },
      expected: {
        action: "created",
        number: 10,
        title: "Window title",
        url: "https://github.com/example-org/another-repo/issues/10#issuecomment-99",
        sender: "bob",
      },
    },
    {
      repo: "example-org/third.repo",
      event: "release",
      delivery: "d-release",
      payload: {
        action: "published",
        repository: { full_name: "example-org/third.repo" },
        release: {
          name: "",
          tag_name: "v1.2.3",
          body: "Release notes body",
          html_url: "https://github.com/example-org/third.repo/releases/tag/v1.2.3",
        },
        sender: { login: "carol" },
      },
      expected: {
        action: "published",
        number: null,
        title: "v1.2.3",
        url: "https://github.com/example-org/third.repo/releases/tag/v1.2.3",
        sender: "carol",
      },
    },
    {
      repo: "example-org/MixedCaseRepo",
      event: "discussion",
      delivery: "d-discussion",
      payload: {
        action: "created",
        repository: { full_name: "example-org/MixedCaseRepo" },
        discussion: {
          number: 3,
          title: "Backup schedule",
          body: "Discussion body",
          html_url: "https://github.com/example-org/MixedCaseRepo/discussions/3",
        },
      },
      expected: {
        action: "created",
        number: 3,
        title: "Backup schedule",
        url: "https://github.com/example-org/MixedCaseRepo/discussions/3",
        sender: null,
      },
    },
    {
      repo: "example-org/MixedCaseRepo",
      event: "push",
      delivery: "d-push",
      payload: {
        ref: "refs/heads/main",
        compare: "https://github.com/example-org/MixedCaseRepo/compare/aaa...bbb",
        head_commit: {
          message: "feat: add backup\n\ndetailed commit body should not be kept",
          url: "https://github.com/example-org/MixedCaseRepo/commit/bbb",
        },
        repository: { full_name: "example-org/MixedCaseRepo" },
        sender: { login: "dave" },
      },
      expected: {
        action: null,
        number: null,
        title: "feat: add backup",
        url: "https://github.com/example-org/MixedCaseRepo/compare/aaa...bbb",
        sender: "dave",
      },
    },
    {
      repo: "example-org/example-repo",
      event: "workflow_run",
      delivery: "d-workflow-run",
      payload: {
        action: "completed",
        repository: { full_name: "example-org/example-repo" },
        workflow_run: {
          run_number: 88,
          display_title: "CI Build",
          name: "CI",
          html_url: "https://github.com/example-org/example-repo/actions/runs/88",
        },
        sender: { login: "ci-bot" },
      },
      expected: {
        action: "completed",
        number: 88,
        title: "CI Build",
        url: "https://github.com/example-org/example-repo/actions/runs/88",
        sender: "ci-bot",
      },
    },
    {
      repo: "example-org/example-repo",
      event: "check_run",
      delivery: "d-check-run",
      payload: {
        action: "completed",
        repository: { full_name: "example-org/example-repo" },
        check_run: {
          name: "unit-tests",
          html_url: "https://github.com/example-org/example-repo/runs/999",
        },
        sender: { login: "ci-bot" },
      },
      expected: {
        action: "completed",
        number: null,
        title: "unit-tests",
        url: "https://github.com/example-org/example-repo/runs/999",
        sender: "ci-bot",
      },
    },
  ];

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    const req = await makeWebhookRequest({
      payload: c.payload,
      event: c.event,
      delivery: c.delivery,
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, seq: i + 1 });
  }

  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored.length, cases.length);
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    assert.equal(stored[i].repo, c.repo);
    assert.equal(stored[i].event, c.event);
    assert.equal(stored[i].action, c.expected.action);
    assert.equal(stored[i].number, c.expected.number);
    assert.equal(stored[i].title, c.expected.title);
    assert.equal(stored[i].url, c.expected.url);
    assert.equal(stored[i].sender, c.expected.sender);
  }
  const snapshot = env.QUEUE_DO.getRawStorageSnapshot();
  assert.equal(snapshot.includes("detailed commit body"), false);
  assert.equal(snapshot.includes("Secret comment body"), false);
});

test("1c. POST /webhook normalizes type-confused fields (e.g. number:\"7\", sender.login:[\"a\"]) to null", async () => {
  const env = createEnv();
  const payload = {
    action: 123,
    repository: {
      full_name: ALLOWED_REPO,
      html_url: 999,
    },
    issue: {
      number: "7",
      title: ["not-a-string"],
      html_url: { href: "https://example.com" },
    },
    sender: {
      login: ["a"],
    },
  };

  const res = await worker.fetch(
    await makeWebhookRequest({
      payload,
      event: "issues",
      delivery: "d-type-confusion",
    }),
    env,
  );
  assert.equal(res.status, 200);
  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].action, null);
  assert.equal(stored[0].number, null);
  assert.equal(stored[0].title, null);
  assert.equal(stored[0].url, null);
  assert.equal(stored[0].sender, null);
});

test("1d. POST /webhook prioritizes review.html_url for pull_request_review", async () => {
  const env = createEnv();
  const payload = {
    action: "submitted",
    repository: {
      full_name: ALLOWED_REPO,
      html_url: `https://github.com/${ALLOWED_REPO}`,
    },
    pull_request: {
      number: 55,
      title: "Implement feature",
      html_url: `https://github.com/${ALLOWED_REPO}/pull/55`,
    },
    review: {
      body: "DO_NOT_STORE_REVIEW_BODY",
      html_url: `https://github.com/${ALLOWED_REPO}/pull/55#pullrequestreview-98765`,
    },
    sender: { login: "reviewer" },
  };

  const res = await worker.fetch(
    await makeWebhookRequest({
      payload,
      event: "pull_request_review",
      delivery: "d-pr-review",
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(
    env.QUEUE_DO.getRawStorageSnapshot().includes("DO_NOT_STORE_REVIEW_BODY"),
    false,
  );
  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored[0].event, "pull_request_review");
  assert.equal(stored[0].number, 55);
  assert.equal(
    stored[0].url,
    `https://github.com/${ALLOWED_REPO}/pull/55#pullrequestreview-98765`,
  );
});

test("1e. POST /webhook prioritizes comment.html_url for commit_comment fallback path", async () => {
  const env = createEnv();
  const payload = {
    action: "created",
    repository: {
      full_name: ALLOWED_REPO,
      html_url: `https://github.com/${ALLOWED_REPO}`,
    },
    comment: {
      body: "DO_NOT_STORE_COMMIT_COMMENT_BODY",
      html_url: `https://github.com/${ALLOWED_REPO}/commit/abc123#commitcomment-42`,
    },
    sender: { login: "commenter" },
  };

  const res = await worker.fetch(
    await makeWebhookRequest({
      payload,
      event: "commit_comment",
      delivery: "d-commit-comment",
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(
    env.QUEUE_DO.getRawStorageSnapshot().includes("DO_NOT_STORE_COMMIT_COMMENT_BODY"),
    false,
  );
  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored[0].event, "commit_comment");
  assert.equal(stored[0].number, null);
  assert.equal(
    stored[0].url,
    `https://github.com/${ALLOWED_REPO}/commit/abc123#commitcomment-42`,
  );
});

test("1f. POST /webhook truncates event (100), action (100), sender (100), and url (2048) by Unicode code points", async () => {
  const env = createEnv();
  const exactEvent = "e".repeat(100);
  const exactAction = "a".repeat(100);
  const exactSender = "s".repeat(100);
  const exactUrl =
    "https://github.com/" + "u".repeat(2048 - "https://github.com/".length);

  const resExact = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: exactAction,
        repository: { full_name: ALLOWED_REPO, html_url: exactUrl },
        sender: { login: exactSender },
      },
      event: exactEvent,
      delivery: "d-exact-limits",
    }),
    env,
  );
  assert.equal(resExact.status, 200);

  const overEvent = "x".repeat(99) + "y" + "extra-event-name";
  const overAction = "あ".repeat(99) + "🚀" + "extra";
  const overSender = "b".repeat(99) + "🔥" + "extra";
  const overUrl = "https://github.com/" + "x".repeat(2100);

  const resOver = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: overAction,
        repository: { full_name: ALLOWED_REPO, html_url: overUrl },
        sender: { login: overSender },
      },
      event: overEvent,
      delivery: "d-over-limits",
    }),
    env,
  );
  assert.equal(resOver.status, 200);

  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored.length, 2);
  assert.equal(stored[0].event, exactEvent);
  assert.equal(stored[0].action, exactAction);
  assert.equal(stored[0].sender, exactSender);
  assert.equal(stored[0].url, exactUrl);

  assert.equal(Array.from(stored[1].event).length, 100);
  assert.equal(stored[1].event, "x".repeat(99) + "y");
  assert.equal(Array.from(stored[1].action).length, 100);
  assert.equal(stored[1].action, "あ".repeat(99) + "🚀");
  assert.equal(Array.from(stored[1].sender).length, 100);
  assert.equal(stored[1].sender, "b".repeat(99) + "🔥");
  assert.equal(Array.from(stored[1].url).length, 2048);
  assert.equal(stored[1].url, overUrl.slice(0, 2048));
});

test("2. POST /webhook rejects missing, malformed, or invalid signatures with 401 and does not save", async () => {
  const payload = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
  };
  const badSignatures = [
    null,
    "",
    "sha1=0123456789abcdef0123456789abcdef01234567",
    "sha256=not-hex",
    "sha256=abcd",
    "sha256=" + "0".repeat(64),
  ];

  for (const sig of badSignatures) {
    const env = createEnv();
    const req = await makeWebhookRequest({ payload, signature: sig });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }

  // Signed with a different secret
  const envWrongSecret = createEnv();
  const reqWrongSecret = await makeWebhookRequest({
    payload,
    secret: "wrong-dummy-secret",
  });
  const resWrongSecret = await worker.fetch(reqWrongSecret, envWrongSecret);
  assert.equal(resWrongSecret.status, 401);
  assert.equal(envWrongSecret.QUEUE_DO.stats.putCount, 0);

  // Body tampered after signing
  const originalBody = JSON.stringify(payload);
  const validSigForOriginal = await signBody(originalBody);
  const tamperedBody = JSON.stringify({ ...payload, action: "closed" });
  const envTampered = createEnv();
  const reqTampered = await makeWebhookRequest({
    rawBody: tamperedBody,
    signature: validSigForOriginal,
  });
  const resTampered = await worker.fetch(reqTampered, envTampered);
  assert.equal(resTampered.status, 401);
  assert.equal(envTampered.QUEUE_DO.stats.putCount, 0);

  // Valid signature with only the final hex digit modified -> 401
  const validSig = await signBody(originalBody);
  const lastChar = validSig[validSig.length - 1];
  const flippedLastChar = lastChar === "0" ? "1" : "0";
  const lastDigitMutatedSig = validSig.slice(0, -1) + flippedLastChar;
  const envLastDigit = createEnv();
  const reqLastDigit = await makeWebhookRequest({
    rawBody: originalBody,
    signature: lastDigitMutatedSig,
  });
  const resLastDigit = await worker.fetch(reqLastDigit, envLastDigit);
  assert.equal(resLastDigit.status, 401);
  assert.equal(envLastDigit.QUEUE_DO.stats.putCount, 0);
});

test("2b. POST /webhook fails closed with 500 when GITHUB_WEBHOOK_SECRET or QUEUE_DO is missing", async () => {
  const envs = [
    createEnv({ GITHUB_WEBHOOK_SECRET: "" }),
    { QUEUE_DO: createMockDO(), QUEUE_TOKEN: TEST_QUEUE_TOKEN, ALLOWED_REPOS: TEST_ALLOWED_REPOS },
    createEnv({ QUEUE_DO: undefined }),
    createEnv({ QUEUE_DO: {} }),
    {},
  ];
  for (const env of envs) {
    const req = await makeWebhookRequest({
      payload: { repository: { full_name: ALLOWED_REPO } },
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("content-type"), "application/json");
    if (env.QUEUE_DO?.stats) {
      assert.equal(env.QUEUE_DO.stats.putCount, 0);
    }
  }
});

test("2c. POST /webhook returns 400 on invalid JSON or non-object JSON payload", async () => {
  for (const rawBody of ["{invalid json", "[]", '"hello"', "null"]) {
    const env = createEnv();
    const req = await makeWebhookRequest({ rawBody });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }
});

test("2d. POST /webhook verifies signature against raw bytes for invalid UTF-8 and BOM-prefixed bodies", async () => {
  const invalidUtf8Bytes = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);

  const envValidSigInvalidUtf8 = createEnv();
  const reqValidSigInvalidUtf8 = await makeWebhookRequest({
    rawBodyBytes: invalidUtf8Bytes,
    signature: await signBytes(invalidUtf8Bytes),
  });
  const resValidSigInvalidUtf8 = await worker.fetch(
    reqValidSigInvalidUtf8,
    envValidSigInvalidUtf8,
  );
  assert.equal(resValidSigInvalidUtf8.status, 400);
  assert.equal(envValidSigInvalidUtf8.QUEUE_DO.stats.putCount, 0);

  const lossyDecoded = new TextDecoder("utf-8", { fatal: false }).decode(
    invalidUtf8Bytes,
  );
  const envWrongSigInvalidUtf8 = createEnv();
  const reqWrongSigInvalidUtf8 = await makeWebhookRequest({
    rawBodyBytes: invalidUtf8Bytes,
    signature: await signBody(lossyDecoded),
  });
  const resWrongSigInvalidUtf8 = await worker.fetch(
    reqWrongSigInvalidUtf8,
    envWrongSigInvalidUtf8,
  );
  assert.equal(resWrongSigInvalidUtf8.status, 401);
  assert.equal(envWrongSigInvalidUtf8.QUEUE_DO.stats.putCount, 0);

  const jsonText = JSON.stringify({
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 9, title: "BOM test" },
  });
  const jsonBytes = new TextEncoder().encode(jsonText);
  const bomBytes = new Uint8Array(3 + jsonBytes.length);
  bomBytes.set([0xef, 0xbb, 0xbf], 0);
  bomBytes.set(jsonBytes, 3);

  const envBomValid = createEnv();
  const reqBomValid = await makeWebhookRequest({
    rawBodyBytes: bomBytes,
    signature: await signBytes(bomBytes),
    delivery: "d-bom-valid",
  });
  const resBomValid = await worker.fetch(reqBomValid, envBomValid);
  assert.equal(resBomValid.status, 200);
  assert.equal(envBomValid.QUEUE_DO.stats.putCount, 1);

  const envBomWrongSig = createEnv();
  const reqBomWrongSig = await makeWebhookRequest({
    rawBodyBytes: bomBytes,
    signature: await signBody(jsonText),
    delivery: "d-bom-wrong-sig",
  });
  const resBomWrongSig = await worker.fetch(reqBomWrongSig, envBomWrongSig);
  assert.equal(resBomWrongSig.status, 401);
  assert.equal(envBomWrongSig.QUEUE_DO.stats.putCount, 0);
});

test("2e. POST /webhook enforces 512 KiB limit via Content-Length pre-check and streaming limit (413), allowing exact 512 KiB", async () => {
  const dummyValidFormatSig = "sha256=" + "a".repeat(64);

  function createTrackingBodyRequest({ headers }) {
    let bodyRead = false;
    const stream = new ReadableStream(
      {
        pull(controller) {
          bodyRead = true;
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const req = new Request("https://example.workers.dev/webhook", {
      method: "POST",
      headers,
      body: stream,
      duplex: "half",
    });
    return { req, wasBodyRead: () => bodyRead };
  }

  // 1. Malformed or missing signature -> 401 WITHOUT reading body
  for (const badSig of [null, "sha256=short", "sha1=" + "a".repeat(40)]) {
    const env = createEnv();
    const headers = new Headers({ "content-type": "application/json" });
    if (badSig !== null) {
      headers.set("X-Hub-Signature-256", badSig);
    }
    const { req, wasBodyRead } = createTrackingBodyRequest({ headers });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 401);
    assert.equal(wasBodyRead(), false);
    assert.equal(req.bodyUsed, false);
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }

  // 2. Content-Length > 512 KiB -> 413 WITHOUT reading body
  for (const oversized of [String(MAX_BODY_BYTES + 1), "999999999999999999999999"]) {
    const env = createEnv();
    const { req, wasBodyRead } = createTrackingBodyRequest({
      headers: new Headers({
        "content-type": "application/json",
        "X-Hub-Signature-256": dummyValidFormatSig,
        "Content-Length": oversized,
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 413);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(wasBodyRead(), false);
    assert.equal(req.bodyUsed, false);
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }

  // 3. Invalid Content-Length -> 400 WITHOUT reading body
  for (const badLength of ["", "-1", "abc", "12.5", "100, 100"]) {
    const env = createEnv();
    const { req, wasBodyRead } = createTrackingBodyRequest({
      headers: new Headers({
        "content-type": "application/json",
        "X-Hub-Signature-256": dummyValidFormatSig,
        "Content-Length": badLength,
      }),
    });
    const res = await worker.fetch(req, env);
    assert.equal(
      res.status,
      400,
      `Expected 400 for Content-Length=${JSON.stringify(badLength)}`,
    );
    assert.equal(wasBodyRead(), false);
    assert.equal(req.bodyUsed, false);
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }

  // 4. Exact 512 KiB payload succeeds (200)
  {
    const env = createEnv();
    const baseObj = {
      action: "opened",
      repository: { full_name: ALLOWED_REPO },
      issue: { number: 512, title: "Exact limit", body: "" },
    };
    const baseLen = Buffer.byteLength(JSON.stringify(baseObj), "utf8");
    const padLen = MAX_BODY_BYTES - baseLen;
    baseObj.issue.body = "x".repeat(padLen);
    const exactBody = JSON.stringify(baseObj);
    assert.equal(Buffer.byteLength(exactBody, "utf8"), MAX_BODY_BYTES);

    const req = await makeWebhookRequest({
      rawBody: exactBody,
      event: "issues",
      delivery: "d-exact-512k",
      extraHeaders: { "Content-Length": String(MAX_BODY_BYTES) },
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, seq: 1 });
  }

  // 5. Missing Content-Length with normal chunked body -> succeeds (200)
  {
    const env = createEnv();
    const bodyText = JSON.stringify({
      action: "opened",
      repository: { full_name: ALLOWED_REPO },
      issue: { number: 1, title: "Chunked body" },
    });
    const sig = await signBody(bodyText);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(bodyText));
        controller.close();
      },
    });
    const req = new Request("https://example.workers.dev/webhook", {
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        "X-GitHub-Event": "issues",
        "X-GitHub-Delivery": "d-no-content-length",
        "X-Hub-Signature-256": sig,
      }),
      body: stream,
      duplex: "half",
    });
    assert.equal(req.headers.get("Content-Length"), null);
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.equal(env.QUEUE_DO.stats.putCount, 1);
  }

  // 6. Missing Content-Length and spoofed small Content-Length with >512 KiB streamed body -> 413
  for (const spoofedLength of [null, "10"]) {
    const env = createEnv();
    const chunk64k = new Uint8Array(64 * 1024);
    let sentChunks = 0;
    const oversizedStream = new ReadableStream(
      {
        pull(controller) {
          if (sentChunks < 20) {
            sentChunks += 1;
            controller.enqueue(chunk64k);
          } else {
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    const headers = new Headers({
      "content-type": "application/json",
      "X-Hub-Signature-256": dummyValidFormatSig,
    });
    if (spoofedLength !== null) {
      headers.set("Content-Length", spoofedLength);
    }
    const req = new Request("https://example.workers.dev/webhook", {
      method: "POST",
      headers,
      body: oversizedStream,
      duplex: "half",
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 413);
    assert.equal(sentChunks, 9); // 8 * 64KiB = 512KiB, 9th chunk triggers 413
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }
});

test("3. POST /webhook ignores repos outside allowlist (including prefix match, missing repository, or wrong case) with 202", async () => {
  const payloads = [
    { repository: { full_name: "other-org/other-repo" } },
    { repository: { full_name: "example-org/another-repo-evil" } },
    { repository: { full_name: "example-org/mixedcaserepo" } },
    { repository: {} },
    { action: "opened" },
  ];

  for (const payload of payloads) {
    const env = createEnv();
    const req = await makeWebhookRequest({ payload, event: "issues" });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 202);
    assert.equal(res.headers.get("content-type"), "application/json");
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.ignored, true);
    assert.equal(env.QUEUE_DO.stats.putCount, 0);
  }
});

test("3b. POST /webhook fails closed with 500 when ALLOWED_REPOS is unset, empty, or whitespace/commas only (including ping)", async () => {
  const unsetEnvs = [
    createEnv({ ALLOWED_REPOS: undefined }),
    createEnv({ ALLOWED_REPOS: "" }),
    createEnv({ ALLOWED_REPOS: "   " }),
    createEnv({ ALLOWED_REPOS: " , ,  , " }),
  ];

  for (const env of unsetEnvs) {
    for (const event of ["issues", "ping"]) {
      const req = await makeWebhookRequest({
        payload: { repository: { full_name: ALLOWED_REPO } },
        event,
        delivery: `d-unset-${event}`,
      });
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 500);
      assert.equal(res.headers.get("content-type"), "application/json");
      assert.deepEqual(await res.json(), {
        ok: false,
        error: "Server misconfigured",
      });
      assert.equal(env.QUEUE_DO.stats.putCount, 0);
    }
  }
});

test("3c. POST /webhook trims whitespace and ignores empty entries in ALLOWED_REPOS", async () => {
  const env = createEnv({
    ALLOWED_REPOS: " , example-org/example-repo , , example-org/another-repo , ",
  });

  const res1 = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: "example-org/example-repo" },
        issue: { number: 1, title: "Trimmed 1" },
      },
      event: "issues",
      delivery: "d-trim-1",
    }),
    env,
  );
  assert.equal(res1.status, 200);

  const res2 = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: "example-org/another-repo" },
        issue: { number: 2, title: "Trimmed 2" },
      },
      event: "issues",
      delivery: "d-trim-2",
    }),
    env,
  );
  assert.equal(res2.status, 200);

  const resEmpty = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: "" },
      },
      event: "issues",
      delivery: "d-trim-empty",
    }),
    env,
  );
  assert.equal(resEmpty.status, 202);
  assert.equal(env.QUEUE_DO.stats.putCount, 2);
});

test("4. POST /webhook handles ping with 200 without saving (after signature and allowlist checks)", async () => {
  const env = createEnv();
  const req = await makeWebhookRequest({
    payload: {
      zen: "Non-blocking is better than blocking.",
      repository: { full_name: ALLOWED_REPO },
    },
    event: "ping",
    delivery: "ping-1",
  });
  const res = await worker.fetch(req, env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json");
  assert.deepEqual(await res.json(), { ok: true, event: "ping" });
  assert.equal(env.QUEUE_DO.stats.putCount, 0);

  const reqDisallowed = await makeWebhookRequest({
    payload: { repository: { full_name: "someone/else" } },
    event: "ping",
  });
  const resDisallowed = await worker.fetch(reqDisallowed, env);
  assert.equal(resDisallowed.status, 202);
  assert.equal(env.QUEUE_DO.stats.putCount, 0);

  const reqBadSig = await makeWebhookRequest({
    payload: { repository: { full_name: ALLOWED_REPO } },
    event: "ping",
    signature: null,
  });
  const resBadSig = await worker.fetch(reqBadSig, env);
  assert.equal(resBadSig.status, 401);
  assert.equal(env.QUEUE_DO.stats.putCount, 0);
});

test("5. POST /webhook deduplicates by body SHA-256 (including Redeliver with new delivery ID) and by delivery ID", async () => {
  const env = createEnv();
  const payload1 = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 1, title: "First issue" },
  };

  // Initial delivery -> seq 1
  const firstRes = await worker.fetch(
    await makeWebhookRequest({ payload: payload1, delivery: "dup-delivery-1" }),
    env,
  );
  assert.equal(firstRes.status, 200);
  assert.deepEqual(await firstRes.json(), { ok: true, seq: 1 });
  assert.equal(env.QUEUE_DO.stats.putCount, 1);

  // Exact same delivery ID + same body -> duplicate, seq 1
  const sameDeliveryRes = await worker.fetch(
    await makeWebhookRequest({ payload: payload1, delivery: "dup-delivery-1" }),
    env,
  );
  assert.equal(sameDeliveryRes.status, 200);
  assert.deepEqual(await sameDeliveryRes.json(), {
    ok: true,
    duplicate: true,
    seq: 1,
  });
  assert.equal(env.QUEUE_DO.stats.putCount, 1);

  // Redeliver: DIFFERENT delivery ID but IDENTICAL body -> duplicate, seq 1
  const redeliverRes = await worker.fetch(
    await makeWebhookRequest({ payload: payload1, delivery: "redelivered-new-id" }),
    env,
  );
  assert.equal(redeliverRes.status, 200);
  assert.deepEqual(await redeliverRes.json(), {
    ok: true,
    duplicate: true,
    seq: 1,
  });
  assert.equal(env.QUEUE_DO.stats.putCount, 1);

  // Same delivery ID even with different body -> duplicate, seq 1
  const sameIdDiffBodyRes = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "edited",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 1, title: "Edited title" },
      },
      delivery: "dup-delivery-1",
    }),
    env,
  );
  assert.equal(sameIdDiffBodyRes.status, 200);
  assert.deepEqual(await sameIdDiffBodyRes.json(), {
    ok: true,
    duplicate: true,
    seq: 1,
  });
  assert.equal(env.QUEUE_DO.stats.putCount, 1);

  // Missing delivery header with SAME body -> duplicate by body hash
  const missingDeliverySameBodyRes = await worker.fetch(
    await makeWebhookRequest({ payload: payload1, delivery: null }),
    env,
  );
  assert.equal(missingDeliverySameBodyRes.status, 200);
  assert.deepEqual(await missingDeliverySameBodyRes.json(), {
    ok: true,
    duplicate: true,
    seq: 1,
  });

  // Missing delivery header with DIFFERENT bodies -> NOT deduplicated against each other
  const missingDeliveryDiff1 = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 2, title: "Second issue" },
      },
      delivery: null,
    }),
    env,
  );
  const missingDeliveryDiff2 = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 3, title: "Third issue" },
      },
      delivery: null,
    }),
    env,
  );
  assert.deepEqual(await missingDeliveryDiff1.json(), { ok: true, seq: 2 });
  assert.deepEqual(await missingDeliveryDiff2.json(), { ok: true, seq: 3 });
  assert.equal(env.QUEUE_DO.getStoredEvents().length, 3);
});

test("5b. Deduplication expires after 7 days allowing re-registration, and opportunistic cleanup removes expired keys safely", async () => {
  const env = createEnv();
  const payloadA = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 101, title: "Expiring event A" },
  };
  const payloadB = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 102, title: "Expiring event B" },
  };

  // T = 0: enqueue A (seq 1) and B (seq 2)
  const resA1 = await worker.fetch(
    await makeWebhookRequest({ payload: payloadA, delivery: "deliv-a1" }),
    env,
  );
  assert.deepEqual(await resA1.json(), { ok: true, seq: 1 });

  const resB1 = await worker.fetch(
    await makeWebhookRequest({ payload: payloadB, delivery: "deliv-b1" }),
    env,
  );
  assert.deepEqual(await resB1.json(), { ok: true, seq: 2 });

  // T = 7 days - 1 ms: still deduplicated
  env.QUEUE_DO.advanceTime(SEVEN_DAYS_MS - 1);
  const resABeforeExpiry = await worker.fetch(
    await makeWebhookRequest({ payload: payloadA, delivery: "deliv-a-redeliver" }),
    env,
  );
  assert.deepEqual(await resABeforeExpiry.json(), {
    ok: true,
    duplicate: true,
    seq: 1,
  });

  // T = 7 days: expired -> re-registering A succeeds as seq 3 AND cleans up expired B keys without harming new A keys
  env.QUEUE_DO.advanceTime(1);
  const resA2 = await worker.fetch(
    await makeWebhookRequest({ payload: payloadA, delivery: "deliv-a2" }),
    env,
  );
  assert.equal(resA2.status, 200);
  assert.deepEqual(await resA2.json(), { ok: true, seq: 3 });

  // Immediately after re-registration, A must be deduplicated against seq 3 (cleanup did NOT delete new A entry!)
  const resA2Dup = await worker.fetch(
    await makeWebhookRequest({ payload: payloadA, delivery: "deliv-a3" }),
    env,
  );
  assert.deepEqual(await resA2Dup.json(), {
    ok: true,
    duplicate: true,
    seq: 3,
  });

  // Verify expired B dedup entries and old expiry index entries were opportunistically cleaned up
  const remainingDedupKeys = Array.from(env.QUEUE_DO.store.keys()).filter(
    (k) =>
      k.startsWith("dedup_hash:") ||
      k.startsWith("dedup_delivery:") ||
      k.startsWith("dedup_exp:"),
  );
  // Only A's new hash + delivery + 2 expiry index entries = 4 keys remain
  assert.equal(remainingDedupKeys.length, 4);
});

test("6. seq increments monotonically and caps stored events at 200 by dropping oldest", async () => {
  const env = createEnv({ RATE_LIMIT_PER_MINUTE: "300" });
  const total = 205;

  for (let i = 1; i <= total; i++) {
    const req = await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: i, title: `Issue #${i}` },
      },
      event: "issues",
      delivery: `deliv-${i}`,
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, seq: i });
  }

  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored.length, 200);
  assert.equal(stored[0].seq, 6);
  assert.equal(stored[0].number, 6);
  assert.equal(stored[stored.length - 1].seq, 205);
  assert.equal(stored[stored.length - 1].number, 205);

  const queueRes = await worker.fetch(makeQueueRequest({ since: 0 }), env);
  assert.equal(queueRes.status, 200);
  const queueBody = await queueRes.json();
  assert.equal(queueBody.latestSeq, 205);
  assert.equal(queueBody.events.length, 200);
  assert.equal(queueBody.events[0].seq, 6);
  assert.equal(queueBody.events[199].seq, 205);
});

test("6b. Concurrent enqueues via DO are strictly serialized with unique contiguous seq and zero lost updates", async () => {
  // Use asyncDelayMs > 0 to force storage awaits to interleave if serialization were broken.
  const env = createEnv({}, { asyncDelayMs: 2 });
  const concurrency = 25;

  const requests = await Promise.all(
    Array.from({ length: concurrency }, (_, idx) =>
      makeWebhookRequest({
        payload: {
          action: "completed",
          repository: { full_name: ALLOWED_REPO },
          check_run: {
            name: `ci-job-${idx + 1}`,
            html_url: `https://github.com/${ALLOWED_REPO}/runs/${idx + 1}`,
          },
          sender: { login: "ci-bot" },
        },
        event: "check_run",
        delivery: `concurrent-${idx + 1}`,
      }),
    ),
  );

  const responses = await Promise.all(
    requests.map((req) => worker.fetch(req, env)),
  );
  const bodies = await Promise.all(responses.map((r) => r.json()));

  for (const res of responses) {
    assert.equal(res.status, 200);
  }
  const seqs = bodies.map((b) => b.seq).sort((a, b) => a - b);
  assert.deepEqual(
    seqs,
    Array.from({ length: concurrency }, (_, i) => i + 1),
  );

  const stored = env.QUEUE_DO.getStoredEvents();
  assert.equal(stored.length, concurrency);
  assert.deepEqual(
    stored.map((e) => e.seq),
    Array.from({ length: concurrency }, (_, i) => i + 1),
  );
  assert.ok(env.QUEUE_DO.stats.blockConcurrencyCount >= concurrency);

  // Concurrent identical duplicate deliveries -> exactly 1 enqueued, rest duplicate with same seq
  const dupEnv = createEnv({}, { asyncDelayMs: 2 });
  const sharedPayload = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 999, title: "Simultaneous duplicate" },
  };
  const dupRequests = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      makeWebhookRequest({
        payload: sharedPayload,
        event: "issues",
        delivery: `race-dup-${idx}`,
      }),
    ),
  );
  const dupResponses = await Promise.all(
    dupRequests.map((req) => worker.fetch(req, dupEnv)),
  );
  const dupBodies = await Promise.all(dupResponses.map((r) => r.json()));

  const freshCount = dupBodies.filter((b) => b.ok && !b.duplicate).length;
  const dupCount = dupBodies.filter((b) => b.ok && b.duplicate).length;
  assert.equal(freshCount, 1);
  assert.equal(dupCount, 9);
  for (const b of dupBodies) {
    assert.equal(b.seq, 1);
  }
  assert.equal(dupEnv.QUEUE_DO.getStoredEvents().length, 1);
});

test("6c. INITIAL_SEQ continues seq from empty DO, never rewinds, and fails closed (500) on invalid values", async () => {
  const queueDo = createMockDO();
  const envWithInitial = createEnv({ QUEUE_DO: queueDo, INITIAL_SEQ: "100" });

  // Empty DO returns latestSeq = 100 on GET /queue without writing
  const emptyQueueRes = await worker.fetch(
    makeQueueRequest({ since: 100 }),
    envWithInitial,
  );
  assert.equal(emptyQueueRes.status, 200);
  assert.deepEqual(await emptyQueueRes.json(), { events: [], latestSeq: 100 });
  assert.equal(queueDo.stats.putCount, 0);

  // First webhook gets seq 101
  const firstWebhook = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 1, title: "After migration" },
      },
      delivery: "d-init-1",
    }),
    envWithInitial,
  );
  assert.equal(firstWebhook.status, 200);
  assert.deepEqual(await firstWebhook.json(), { ok: true, seq: 101 });

  // Lowering or removing INITIAL_SEQ must NEVER rewind latestSeq
  for (const nextEnv of [
    createEnv({ QUEUE_DO: queueDo, INITIAL_SEQ: "50" }),
    createEnv({ QUEUE_DO: queueDo, INITIAL_SEQ: "" }),
    createEnv({ QUEUE_DO: queueDo, INITIAL_SEQ: undefined }),
  ]) {
    const qRes = await worker.fetch(makeQueueRequest({ since: 100 }), nextEnv);
    assert.equal(qRes.status, 200);
    const qBody = await qRes.json();
    assert.equal(qBody.latestSeq, 101);
    assert.deepEqual(
      qBody.events.map((e) => e.seq),
      [101],
    );
  }

  // Non-empty DO with larger INITIAL_SEQ keeps existing persisted seq (INITIAL_SEQ only applies when DO is empty)
  const envLargerInitial = createEnv({ QUEUE_DO: queueDo, INITIAL_SEQ: "500" });
  const secondWebhook = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 2, title: "Second after migration" },
      },
      delivery: "d-init-2",
    }),
    envLargerInitial,
  );
  assert.equal(secondWebhook.status, 200);
  assert.deepEqual(await secondWebhook.json(), { ok: true, seq: 102 });

  // Invalid INITIAL_SEQ -> 500 fail closed on both POST /webhook and GET /queue
  for (const badVal of ["-1", "abc", "1.5", "1e2", "9007199254740992"]) {
    const badEnv = createEnv({ INITIAL_SEQ: badVal });
    const whRes = await worker.fetch(
      await makeWebhookRequest({
        payload: { repository: { full_name: ALLOWED_REPO } },
      }),
      badEnv,
    );
    assert.equal(whRes.status, 500, `Expected 500 on webhook for INITIAL_SEQ=${badVal}`);
    assert.deepEqual(await whRes.json(), {
      ok: false,
      error: "Server misconfigured",
    });

    const qRes = await worker.fetch(makeQueueRequest(), badEnv);
    assert.equal(qRes.status, 500, `Expected 500 on queue for INITIAL_SEQ=${badVal}`);
    assert.deepEqual(await qRes.json(), {
      ok: false,
      error: "Server misconfigured",
    });
  }
});

test("6d. Per-repo rate limit enforces 429 + Retry-After, isolates repos, excludes ping/dup/disallowed, recovers after 60s, and validates env", async () => {
  // 1. Default rate limit (60/min/repo) allows CI burst of 60 events and rejects 61st with 429
  {
    const env = createEnv();
    for (let i = 1; i <= 60; i++) {
      const res = await worker.fetch(
        await makeWebhookRequest({
          payload: {
            action: "completed",
            repository: { full_name: ALLOWED_REPO },
            check_run: { name: `check-${i}` },
          },
          event: "check_run",
          delivery: `burst-${i}`,
        }),
        env,
      );
      assert.equal(res.status, 200);
    }
    const res61 = await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "completed",
          repository: { full_name: ALLOWED_REPO },
          check_run: { name: "check-61" },
        },
        event: "check_run",
        delivery: "burst-61",
      }),
      env,
    );
    assert.equal(res61.status, 429);
    assert.equal(res61.headers.get("content-type"), "application/json");
    const retryAfter = Number(res61.headers.get("retry-after"));
    assert.ok(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60);
    assert.deepEqual(await res61.json(), {
      ok: false,
      error: "Too Many Requests",
    });
  }

  // 2. Custom RATE_LIMIT_PER_MINUTE=3: counting rules, per-repo isolation, window recovery
  {
    const env = createEnv({ RATE_LIMIT_PER_MINUTE: "3" });

    // ping and disallowed repos do NOT count against the rate limit
    for (let i = 0; i < 5; i++) {
      const pingRes = await worker.fetch(
        await makeWebhookRequest({
          payload: { repository: { full_name: ALLOWED_REPO } },
          event: "ping",
          delivery: `ping-${i}`,
        }),
        env,
      );
      assert.equal(pingRes.status, 200);

      const disallowedRes = await worker.fetch(
        await makeWebhookRequest({
          payload: { repository: { full_name: "other-org/not-allowed" } },
          event: "issues",
          delivery: `disallowed-${i}`,
        }),
        env,
      );
      assert.equal(disallowedRes.status, 202);
    }

    // Enqueue 3 events at t=0, t=10s, t=20s
    const payload1 = {
      action: "opened",
      repository: { full_name: ALLOWED_REPO },
      issue: { number: 1, title: "RL 1" },
    };
    const r1 = await worker.fetch(
      await makeWebhookRequest({ payload: payload1, delivery: "rl-1" }),
      env,
    );
    assert.equal(r1.status, 200);

    // Duplicate does NOT count against the rate limit
    for (let i = 0; i < 5; i++) {
      const dupRes = await worker.fetch(
        await makeWebhookRequest({ payload: payload1, delivery: `rl-dup-${i}` }),
        env,
      );
      assert.equal(dupRes.status, 200);
      assert.deepEqual(await dupRes.json(), { ok: true, duplicate: true, seq: 1 });
    }

    env.QUEUE_DO.advanceTime(10_000); // t = 10s
    const r2 = await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "opened",
          repository: { full_name: ALLOWED_REPO },
          issue: { number: 2, title: "RL 2" },
        },
        delivery: "rl-2",
      }),
      env,
    );
    assert.equal(r2.status, 200);

    env.QUEUE_DO.advanceTime(10_000); // t = 20s
    const r3 = await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "opened",
          repository: { full_name: ALLOWED_REPO },
          issue: { number: 3, title: "RL 3" },
        },
        delivery: "rl-3",
      }),
      env,
    );
    assert.equal(r3.status, 200);

    // At t = 25s, 4th new event for ALLOWED_REPO -> 429 with Retry-After = 35s (60 - 25)
    env.QUEUE_DO.advanceTime(5_000); // t = 25s
    const blockedPayload = {
      action: "opened",
      repository: { full_name: ALLOWED_REPO },
      issue: { number: 4, title: "RL 4 blocked then retried" },
    };
    const r4Blocked = await worker.fetch(
      await makeWebhookRequest({ payload: blockedPayload, delivery: "rl-4" }),
      env,
    );
    assert.equal(r4Blocked.status, 429);
    assert.equal(r4Blocked.headers.get("retry-after"), "35");

    // Duplicates of already-enqueued events STILL return 200 duplicate:true even when repo is at limit
    const dupAtLimit = await worker.fetch(
      await makeWebhookRequest({ payload: payload1, delivery: "rl-dup-at-limit" }),
      env,
    );
    assert.equal(dupAtLimit.status, 200);
    assert.deepEqual(await dupAtLimit.json(), {
      ok: true,
      duplicate: true,
      seq: 1,
    });

    // Another repo is completely unaffected by ALLOWED_REPO's rate limit
    const otherRepoRes = await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "opened",
          repository: { full_name: SECOND_ALLOWED_REPO },
          issue: { number: 1, title: "Other repo OK" },
        },
        delivery: "rl-other-1",
      }),
      env,
    );
    assert.equal(otherRepoRes.status, 200);
    assert.deepEqual(await otherRepoRes.json(), { ok: true, seq: 4 });

    // At t = 59.999s -> still rate limited (Retry-After: 1)
    env.QUEUE_DO.advanceTime(34_999); // t = 59.999s
    const r4StillBlocked = await worker.fetch(
      await makeWebhookRequest({ payload: blockedPayload, delivery: "rl-4" }),
      env,
    );
    assert.equal(r4StillBlocked.status, 429);
    assert.equal(r4StillBlocked.headers.get("retry-after"), "1");

    // At t = 60.000s -> oldest entry (t=0) leaves the 60s window -> previously 429'd payload now succeeds!
    env.QUEUE_DO.advanceTime(1); // t = 60.000s
    const r4Recovered = await worker.fetch(
      await makeWebhookRequest({ payload: blockedPayload, delivery: "rl-4" }),
      env,
    );
    assert.equal(r4Recovered.status, 200);
    assert.deepEqual(await r4Recovered.json(), { ok: true, seq: 5 });
  }

  // 3. Invalid RATE_LIMIT_PER_MINUTE -> 500 fail closed; empty string -> default 60
  {
    const envEmpty = createEnv({ RATE_LIMIT_PER_MINUTE: "   " });
    const resEmpty = await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "opened",
          repository: { full_name: ALLOWED_REPO },
          issue: { number: 1, title: "Default RL" },
        },
        delivery: "rl-default-check",
      }),
      envEmpty,
    );
    assert.equal(resEmpty.status, 200);

    for (const badVal of ["0", "-1", "abc", "1.5", "9007199254740992"]) {
      const badEnv = createEnv({ RATE_LIMIT_PER_MINUTE: badVal });
      const res = await worker.fetch(
        await makeWebhookRequest({
          payload: { repository: { full_name: ALLOWED_REPO } },
        }),
        badEnv,
      );
      assert.equal(
        res.status,
        500,
        `Expected 500 for RATE_LIMIT_PER_MINUTE=${badVal}`,
      );
      assert.deepEqual(await res.json(), {
        ok: false,
        error: "Server misconfigured",
      });
    }
  }
});

test("7. GET /queue enforces Bearer authentication and fails closed when QUEUE_TOKEN or QUEUE_DO is unset", async () => {
  const env = createEnv();

  const resMissing = await worker.fetch(
    makeQueueRequest({ authHeader: null }),
    env,
  );
  assert.equal(resMissing.status, 401);
  assert.equal(resMissing.headers.get("content-type"), "application/json");
  assert.equal(resMissing.headers.get("www-authenticate"), "Bearer");

  const resWrongScheme = await worker.fetch(
    makeQueueRequest({ authHeader: `Basic ${TEST_QUEUE_TOKEN}` }),
    env,
  );
  assert.equal(resWrongScheme.status, 401);

  const resEmptyBearer = await worker.fetch(
    makeQueueRequest({ authHeader: "Bearer " }),
    env,
  );
  assert.equal(resEmptyBearer.status, 401);

  const resWrongToken = await worker.fetch(
    makeQueueRequest({ token: "wrong-token" }),
    env,
  );
  assert.equal(resWrongToken.status, 401);

  const sameLengthWrong = "x".repeat(TEST_QUEUE_TOKEN.length);
  const resSameLenWrong = await worker.fetch(
    makeQueueRequest({ token: sameLengthWrong }),
    env,
  );
  assert.equal(resSameLenWrong.status, 401);

  const lastCharDiffToken =
    TEST_QUEUE_TOKEN.slice(0, -1) +
    (TEST_QUEUE_TOKEN.endsWith("x") ? "y" : "x");
  const resLastCharDiff = await worker.fetch(
    makeQueueRequest({ token: lastCharDiffToken }),
    env,
  );
  assert.equal(resLastCharDiff.status, 401);

  for (const badEnv of [
    createEnv({ QUEUE_TOKEN: "" }),
    { QUEUE_DO: createMockDO(), GITHUB_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET },
    createEnv({ QUEUE_DO: undefined }),
    {},
  ]) {
    const resNoToken = await worker.fetch(makeQueueRequest(), badEnv);
    assert.equal(resNoToken.status, 500);
  }

  const resOk = await worker.fetch(makeQueueRequest(), env);
  assert.equal(resOk.status, 200);
  assert.equal(resOk.headers.get("content-type"), "application/json");
  assert.deepEqual(await resOk.json(), { events: [], latestSeq: 0 });
});

test("8. GET /queue filters by since, returns latestSeq, omits internal fields, and rejects invalid since", async () => {
  const env = createEnv();

  for (let i = 1; i <= 3; i++) {
    await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "opened",
          repository: { full_name: ALLOWED_REPO },
          issue: {
            number: i,
            title: `Title ${i}`,
            html_url: `https://github.com/${ALLOWED_REPO}/issues/${i}`,
          },
          sender: { login: "tester" },
        },
        event: "issues",
        delivery: `delivery-${i}`,
      }),
      env,
    );
  }

  const resAll = await worker.fetch(makeQueueRequest(), env);
  assert.equal(resAll.status, 200);
  const bodyAll = await resAll.json();
  assert.equal(bodyAll.latestSeq, 3);
  assert.equal(bodyAll.events.length, 3);
  assert.deepEqual(
    bodyAll.events.map((e) => e.seq),
    [1, 2, 3],
  );
  for (const ev of bodyAll.events) {
    assert.equal("delivery" in ev, false);
    assert.deepEqual(Object.keys(ev).sort(), [
      "action",
      "event",
      "number",
      "repo",
      "sender",
      "seq",
      "title",
      "ts",
      "url",
    ]);
  }

  const resSince0 = await worker.fetch(makeQueueRequest({ since: 0 }), env);
  assert.equal(resSince0.status, 200);
  const bodySince0 = await resSince0.json();
  assert.equal(bodySince0.latestSeq, 3);
  assert.deepEqual(
    bodySince0.events.map((e) => e.seq),
    [1, 2, 3],
  );

  const resSince1 = await worker.fetch(makeQueueRequest({ since: 1 }), env);
  assert.equal(resSince1.status, 200);
  const bodySince1 = await resSince1.json();
  assert.equal(bodySince1.latestSeq, 3);
  assert.deepEqual(
    bodySince1.events.map((e) => e.seq),
    [2, 3],
  );

  const resSince3 = await worker.fetch(makeQueueRequest({ since: 3 }), env);
  assert.equal(resSince3.status, 200);
  assert.deepEqual(await resSince3.json(), { events: [], latestSeq: 3 });

  const resSinceFuture = await worker.fetch(
    makeQueueRequest({ since: 999 }),
    env,
  );
  assert.equal(resSinceFuture.status, 200);
  assert.deepEqual(await resSinceFuture.json(), { events: [], latestSeq: 3 });

  const resMaxSafe = await worker.fetch(
    makeQueueRequest({ since: "9007199254740991" }),
    env,
  );
  assert.equal(resMaxSafe.status, 200);

  for (const badSince of ["-1", "abc", "1.5", "", "1e2", " 1", "9007199254740992"]) {
    const resBad = await worker.fetch(
      makeQueueRequest({ since: badSince }),
      env,
    );
    assert.equal(
      resBad.status,
      400,
      `Expected 400 for since=${JSON.stringify(badSince)}`,
    );
    assert.equal(resBad.headers.get("content-type"), "application/json");
  }
});

test("8b. Corrupted DO storage returns 500 without crashing or overwriting storage", async () => {
  const corruptedCases = [
    { meta: "not-an-object" },
    { meta: { latestSeq: -5 } },
    { "ev:0000000000000001": { seq: "bad" } },
  ];

  for (const initial of corruptedCases) {
    const queueDo = createMockDO({ initial });
    const env = createEnv({ QUEUE_DO: queueDo });

    const queueRes = await worker.fetch(makeQueueRequest(), env);
    assert.equal(queueRes.status, 500);
    assert.equal(queueRes.headers.get("content-type"), "application/json");
    assert.deepEqual(await queueRes.json(), {
      ok: false,
      error: "Queue storage is corrupted",
    });

    const webhookRes = await worker.fetch(
      await makeWebhookRequest({
        payload: {
          action: "opened",
          repository: { full_name: ALLOWED_REPO },
          issue: { number: 1, title: "Test" },
        },
      }),
      env,
    );
    assert.equal(webhookRes.status, 500);
    assert.equal(queueDo.stats.putCount, 0);
  }
});

test("8c. DO storage put exception returns 500 and does not leak exception message in response", async () => {
  const secretInternalError =
    "DO storage PUT failed: SQLITE_FULL (internal-detail-9999)";
  const queueDo = createMockDO();
  queueDo.storage.put = async () => {
    throw new Error(secretInternalError);
  };
  const env = createEnv({ QUEUE_DO: queueDo });

  const res = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 1, title: "Storage error test" },
      },
      event: "issues",
      delivery: "d-do-put-error",
    }),
    env,
  );

  assert.equal(res.status, 500);
  assert.equal(res.headers.get("content-type"), "application/json");
  const rawText = await res.text();
  assert.equal(rawText.includes(secretInternalError), false);
  assert.equal(rawText.includes("SQLITE_FULL"), false);
  assert.equal(rawText.includes("internal-detail-9999"), false);
  assert.deepEqual(JSON.parse(rawText), {
    ok: false,
    error: "Internal Server Error",
  });
});

test("8d. DO recovers cleanly after transient storage put error without deadlocking subsequent requests", async () => {
  const queueDo = createMockDO();
  const originalPut = queueDo.storage.put.bind(queueDo.storage);
  let shouldFail = true;
  queueDo.storage.put = async (...args) => {
    if (shouldFail) {
      shouldFail = false;
      throw new Error("transient storage failure");
    }
    return originalPut(...args);
  };
  const env = createEnv({ QUEUE_DO: queueDo });

  const payload = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 101, title: "Recoverable event" },
  };

  const failRes = await worker.fetch(
    await makeWebhookRequest({
      payload,
      event: "issues",
      delivery: "d-recover-1",
    }),
    env,
  );
  assert.equal(failRes.status, 500);

  // Subsequent retry with the same payload/delivery succeeds cleanly at seq=1 (not deduped, not deadlocked)
  const retryRes = await worker.fetch(
    await makeWebhookRequest({
      payload,
      event: "issues",
      delivery: "d-recover-1",
    }),
    env,
  );
  assert.equal(retryRes.status, 200);
  assert.deepEqual(await retryRes.json(), { ok: true, seq: 1 });

  const queueRes = await worker.fetch(makeQueueRequest({ since: 0 }), env);
  assert.equal(queueRes.status, 200);
  const queueBody = await queueRes.json();
  assert.equal(queueBody.latestSeq, 1);
  assert.equal(queueBody.events.length, 1);
  assert.equal(queueBody.events[0].title, "Recoverable event");
});

test("9. GET /health returns only { ok: true } without auth; unknown paths return 404; method mismatch returns 405", async () => {
  const healthRes = await worker.fetch(
    new Request("https://example.workers.dev/health", { method: "GET" }),
    {},
  );
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.headers.get("content-type"), "application/json");
  const healthBody = await healthRes.json();
  assert.deepEqual(healthBody, { ok: true });
  assert.deepEqual(Object.keys(healthBody), ["ok"]);

  const env = createEnv();

  for (const path of ["/", "/unknown", "/webhook/extra", "/queue/"]) {
    const res = await worker.fetch(
      new Request(`https://example.workers.dev${path}`, { method: "GET" }),
      env,
    );
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), "application/json");
  }

  const mismatchCases = [
    { path: "/webhook", method: "GET", allow: "POST" },
    { path: "/webhook", method: "PUT", allow: "POST" },
    { path: "/queue", method: "POST", allow: "GET" },
    { path: "/queue", method: "DELETE", allow: "GET" },
    { path: "/health", method: "POST", allow: "GET" },
  ];

  for (const c of mismatchCases) {
    const res = await worker.fetch(
      new Request(`https://example.workers.dev${c.path}`, { method: c.method }),
      env,
    );
    assert.equal(res.status, 405);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(res.headers.get("allow"), c.allow);
  }
});
