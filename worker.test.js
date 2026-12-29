import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";

const TEST_WEBHOOK_SECRET = "dummy-webhook-secret-for-tests-only";
const TEST_QUEUE_TOKEN = "dummy-queue-token-for-tests-only";
const ALLOWED_REPO = "example-org/example-repo";
const TEST_ALLOWED_REPOS = [
  "example-org/example-repo",
  "example-org/another-repo",
  "example-org/third.repo",
  "example-org/MixedCaseRepo",
].join(", ");

function createMockKV(initial = {}) {
  const store = new Map(Object.entries(initial));
  const stats = { getCount: 0, putCount: 0 };

  return {
    store,
    stats,
    async get(key) {
      stats.getCount += 1;
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      stats.putCount += 1;
      store.set(key, String(value));
    },
  };
}

function createEnv(overrides = {}) {
  return {
    QUEUE: createMockKV(),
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

test("1. POST /webhook stores summarized event with valid signature, truncates title to 120 chars, and excludes body", async () => {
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

  const rawStored = env.QUEUE.store.get("events");
  assert.ok(rawStored);
  assert.equal(rawStored.includes("DO_NOT_STORE_THIS_BODY_CONTENT_12345"), false);

  const stored = JSON.parse(rawStored);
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
  assert.equal(stored[0].delivery, "delivery-pr-42");
});

test("1b. POST /webhook extracts fields across issue, issue_comment, release, discussion, push, and all allowlisted repos", async () => {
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

  const stored = JSON.parse(env.QUEUE.store.get("events"));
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
  const rawStored = env.QUEUE.store.get("events");
  assert.equal(rawStored.includes("detailed commit body"), false);
  assert.equal(rawStored.includes("Secret comment body"), false);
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
  const stored = JSON.parse(env.QUEUE.store.get("events"));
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
  const rawStored = env.QUEUE.store.get("events");
  assert.equal(rawStored.includes("DO_NOT_STORE_REVIEW_BODY"), false);
  const stored = JSON.parse(rawStored);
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
  const rawStored = env.QUEUE.store.get("events");
  assert.equal(rawStored.includes("DO_NOT_STORE_COMMIT_COMMENT_BODY"), false);
  const stored = JSON.parse(rawStored);
  assert.equal(stored[0].event, "commit_comment");
  assert.equal(stored[0].number, null);
  assert.equal(
    stored[0].url,
    `https://github.com/${ALLOWED_REPO}/commit/abc123#commitcomment-42`,
  );
});

test("1f. POST /webhook truncates action (100), sender (100), and url (2048) by Unicode code points", async () => {
  const env = createEnv();
  const exactAction = "a".repeat(100);
  const exactSender = "s".repeat(100);
  const exactUrl = "https://github.com/" + "u".repeat(2048 - "https://github.com/".length);

  const resExact = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: exactAction,
        repository: { full_name: ALLOWED_REPO, html_url: exactUrl },
        sender: { login: exactSender },
      },
      event: "issues",
      delivery: "d-exact-limits",
    }),
    env,
  );
  assert.equal(resExact.status, 200);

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
      event: "issues",
      delivery: "d-over-limits",
    }),
    env,
  );
  assert.equal(resOver.status, 200);

  const stored = JSON.parse(env.QUEUE.store.get("events"));
  assert.equal(stored.length, 2);
  assert.equal(stored[0].action, exactAction);
  assert.equal(stored[0].sender, exactSender);
  assert.equal(stored[0].url, exactUrl);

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
    assert.equal(env.QUEUE.stats.putCount, 0);
  }

  // Signed with a different secret
  const envWrongSecret = createEnv();
  const reqWrongSecret = await makeWebhookRequest({
    payload,
    secret: "wrong-dummy-secret",
  });
  const resWrongSecret = await worker.fetch(reqWrongSecret, envWrongSecret);
  assert.equal(resWrongSecret.status, 401);
  assert.equal(envWrongSecret.QUEUE.stats.putCount, 0);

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
  assert.equal(envTampered.QUEUE.stats.putCount, 0);
  // Valid signature with only the final hex digit modified -> 401
  // Detects mutation to prefix-only comparison.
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
  assert.equal(envLastDigit.QUEUE.stats.putCount, 0);
});

test("2b. POST /webhook fails closed with 500 when GITHUB_WEBHOOK_SECRET is empty or missing key (undefined)", async () => {
  const envs = [
    createEnv({ GITHUB_WEBHOOK_SECRET: "" }),
    { QUEUE: createMockKV(), QUEUE_TOKEN: TEST_QUEUE_TOKEN },
    {},
  ];
  for (const env of envs) {
    const req = await makeWebhookRequest({
      payload: { repository: { full_name: ALLOWED_REPO } },
    });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 500);
    assert.equal(res.headers.get("content-type"), "application/json");
    if (env.QUEUE) {
      assert.equal(env.QUEUE.stats.putCount, 0);
    }
  }
});

test("2d. POST /webhook verifies signature against raw bytes for invalid UTF-8 and BOM-prefixed bodies", async () => {
  // Invalid UTF-8 bytes: "{" + 0xFF 0xFE + "}"
  const invalidUtf8Bytes = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);

  // Properly signed invalid UTF-8 -> passes signature, fails UTF-8 decode with 400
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
  assert.equal(envValidSigInvalidUtf8.QUEUE.stats.putCount, 0);

  // Invalid UTF-8 signed over lossy-decoded UTF-8 text (U+FFFD replacement) -> fails signature with 401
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
  assert.equal(envWrongSigInvalidUtf8.QUEUE.stats.putCount, 0);

  // UTF-8 BOM-prefixed JSON bytes
  const jsonText = JSON.stringify({
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 9, title: "BOM test" },
  });
  const jsonBytes = new TextEncoder().encode(jsonText);
  const bomBytes = new Uint8Array(3 + jsonBytes.length);
  bomBytes.set([0xef, 0xbb, 0xbf], 0);
  bomBytes.set(jsonBytes, 3);

  // Signed over raw bytes INCLUDING BOM -> 200 and stored
  const envBomValid = createEnv();
  const reqBomValid = await makeWebhookRequest({
    rawBodyBytes: bomBytes,
    signature: await signBytes(bomBytes),
    delivery: "d-bom-valid",
  });
  const resBomValid = await worker.fetch(reqBomValid, envBomValid);
  assert.equal(resBomValid.status, 200);
  assert.equal(envBomValid.QUEUE.stats.putCount, 1);

  // Signed over JSON text WITHOUT BOM while sending BOM-prefixed raw bytes -> 401
  const envBomWrongSig = createEnv();
  const reqBomWrongSig = await makeWebhookRequest({
    rawBodyBytes: bomBytes,
    signature: await signBody(jsonText),
    delivery: "d-bom-wrong-sig",
  });
  const resBomWrongSig = await worker.fetch(reqBomWrongSig, envBomWrongSig);
  assert.equal(resBomWrongSig.status, 401);
  assert.equal(envBomWrongSig.QUEUE.stats.putCount, 0);
});

test("2e. POST /webhook checks signature format and Content-Length before reading body and rejects >25MB with 413", async () => {
  const MAX_BODY_BYTES = 25 * 1024 * 1024;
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
    assert.equal(env.QUEUE.stats.putCount, 0);
  }

  // 2. Content-Length > 25MB -> 413 WITHOUT reading body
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
    assert.equal(env.QUEUE.stats.putCount, 0);
  }

  // 3. Invalid Content-Length value -> 400 WITHOUT reading body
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
    assert.equal(res.status, 400, `Expected 400 for Content-Length=${JSON.stringify(badLength)}`);
    assert.equal(wasBodyRead(), false);
    assert.equal(req.bodyUsed, false);
    assert.equal(env.QUEUE.stats.putCount, 0);
  }

  // 4. Missing Content-Length with normal body -> succeeds (200)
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
    assert.equal(env.QUEUE.stats.putCount, 1);
  }

  // 5. Missing Content-Length (and spoofed small Content-Length) with >25MB actual body -> 413
  for (const spoofedLength of [null, "10"]) {
    const env = createEnv();
    const oneMbChunk = new Uint8Array(1024 * 1024);
    let sentChunks = 0;
    const oversizedStream = new ReadableStream(
      {
        pull(controller) {
          if (sentChunks < 100) {
            sentChunks += 1;
            controller.enqueue(oneMbChunk);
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
    assert.equal(sentChunks, 26);
    assert.equal(env.QUEUE.stats.putCount, 0);
  }
});

test("2c. POST /webhook returns 400 on invalid JSON or non-object JSON payload", async () => {
  for (const rawBody of ["{invalid json", "[]", '"hello"', "null"]) {
    const env = createEnv();
    const req = await makeWebhookRequest({ rawBody });
    const res = await worker.fetch(req, env);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("content-type"), "application/json");
    assert.equal(env.QUEUE.stats.putCount, 0);
  }
});

test("3. POST /webhook ignores repos outside allowlist (including prefix match, missing repository, or wrong case) with 202", async () => {
  const payloads = [
    { repository: { full_name: "other-org/other-repo" } },
    { repository: { full_name: "example-org/another-repo-evil" } }, // prefix match must be rejected
    { repository: { full_name: "example-org/mixedcaserepo" } }, // case mismatch
    { repository: {} },
    { action: "opened" }, // repository missing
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
    assert.equal(env.QUEUE.stats.putCount, 0);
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
      assert.equal(env.QUEUE.stats.putCount, 0);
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
  assert.equal(env.QUEUE.stats.putCount, 2);
});

test("4. POST /webhook handles ping with 200 without saving (after signature and allowlist checks)", async () => {
  // Allowlisted repo ping -> 200, not saved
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
  assert.equal(env.QUEUE.stats.putCount, 0);

  // Non-allowlisted repo ping -> 202 (allowlist checked before ping)
  const reqDisallowed = await makeWebhookRequest({
    payload: { repository: { full_name: "someone/else" } },
    event: "ping",
  });
  const resDisallowed = await worker.fetch(reqDisallowed, env);
  assert.equal(resDisallowed.status, 202);
  assert.equal(env.QUEUE.stats.putCount, 0);

  // Invalid signature ping -> 401 (signature checked before ping)
  const reqBadSig = await makeWebhookRequest({
    payload: { repository: { full_name: ALLOWED_REPO } },
    event: "ping",
    signature: null,
  });
  const resBadSig = await worker.fetch(reqBadSig, env);
  assert.equal(resBadSig.status, 401);
  assert.equal(env.QUEUE.stats.putCount, 0);
});

test("5. POST /webhook deduplicates re-delivered X-GitHub-Delivery without saving again", async () => {
  const env = createEnv();
  const payload = {
    action: "opened",
    repository: { full_name: ALLOWED_REPO },
    issue: { number: 1, title: "First issue" },
  };

  const firstRes = await worker.fetch(
    await makeWebhookRequest({ payload, delivery: "dup-delivery-1" }),
    env,
  );
  assert.equal(firstRes.status, 200);
  assert.deepEqual(await firstRes.json(), { ok: true, seq: 1 });
  assert.equal(env.QUEUE.stats.putCount, 1);

  const secondRes = await worker.fetch(
    await makeWebhookRequest({ payload, delivery: "dup-delivery-1" }),
    env,
  );
  assert.equal(secondRes.status, 200);
  assert.deepEqual(await secondRes.json(), {
    ok: true,
    duplicate: true,
    seq: 1,
  });
  assert.equal(env.QUEUE.stats.putCount, 1);

  // Missing delivery header should NOT deduplicate against another missing delivery header
  const thirdRes = await worker.fetch(
    await makeWebhookRequest({ payload, delivery: null }),
    env,
  );
  const fourthRes = await worker.fetch(
    await makeWebhookRequest({ payload, delivery: null }),
    env,
  );
  assert.deepEqual(await thirdRes.json(), { ok: true, seq: 2 });
  assert.deepEqual(await fourthRes.json(), { ok: true, seq: 3 });
  assert.equal(JSON.parse(env.QUEUE.store.get("events")).length, 3);
});

test("6. seq increments monotonically and caps stored events at 200 by dropping oldest", async () => {
  const env = createEnv();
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

  const stored = JSON.parse(env.QUEUE.store.get("events"));
  assert.equal(stored.length, 200);
  assert.equal(stored[0].seq, 6);
  assert.equal(stored[0].number, 6);
  assert.equal(stored[stored.length - 1].seq, 205);
  assert.equal(stored[stored.length - 1].number, 205);
});

test("6b. next seq and latestSeq use max seq in KV array even when stored order is out of order", async () => {
  const outOfOrderEvents = [
    {
      seq: 5,
      ts: "2026-12-29T00:00:05.000Z",
      repo: ALLOWED_REPO,
      event: "issues",
      action: "opened",
      number: 5,
      title: "Fifth",
      url: null,
      sender: "alice",
      delivery: "d-5",
    },
    {
      seq: 3,
      ts: "2026-12-29T00:00:03.000Z",
      repo: ALLOWED_REPO,
      event: "issues",
      action: "opened",
      number: 3,
      title: "Third",
      url: null,
      sender: "bob",
      delivery: "d-3",
    },
  ];
  const env = createEnv({
    QUEUE: createMockKV({ events: JSON.stringify(outOfOrderEvents) }),
  });

  const queueBefore = await worker.fetch(makeQueueRequest(), env);
  assert.equal(queueBefore.status, 200);
  const queueBeforeBody = await queueBefore.json();
  assert.equal(queueBeforeBody.latestSeq, 5);

  const webhookRes = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 6, title: "Sixth" },
      },
      event: "issues",
      delivery: "d-6",
    }),
    env,
  );
  assert.equal(webhookRes.status, 200);
  assert.deepEqual(await webhookRes.json(), { ok: true, seq: 6 });

  const queueAfter = await worker.fetch(makeQueueRequest({ since: 5 }), env);
  assert.equal(queueAfter.status, 200);
  const queueAfterBody = await queueAfter.json();
  assert.equal(queueAfterBody.latestSeq, 6);
  assert.deepEqual(
    queueAfterBody.events.map((e) => e.seq),
    [6],
  );
});

test("7. GET /queue enforces Bearer authentication and fails closed when QUEUE_TOKEN is unset", async () => {
  const env = createEnv();

  // Missing header
  const resMissing = await worker.fetch(
    makeQueueRequest({ authHeader: null }),
    env,
  );
  assert.equal(resMissing.status, 401);
  assert.equal(resMissing.headers.get("content-type"), "application/json");

  // Wrong scheme
  const resWrongScheme = await worker.fetch(
    makeQueueRequest({ authHeader: `Basic ${TEST_QUEUE_TOKEN}` }),
    env,
  );
  assert.equal(resWrongScheme.status, 401);

  // Empty Bearer token
  const resEmptyBearer = await worker.fetch(
    makeQueueRequest({ authHeader: "Bearer " }),
    env,
  );
  assert.equal(resEmptyBearer.status, 401);

  // Mismatched token (different length & same length)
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

  // Only the final character differs -> 401
  const lastCharDiffToken =
    TEST_QUEUE_TOKEN.slice(0, -1) +
    (TEST_QUEUE_TOKEN.endsWith("x") ? "y" : "x");
  const resLastCharDiff = await worker.fetch(
    makeQueueRequest({ token: lastCharDiffToken }),
    env,
  );
  assert.equal(resLastCharDiff.status, 401);

  // Empty or missing QUEUE_TOKEN key (undefined) -> fail closed (500)
  for (const envNoToken of [
    createEnv({ QUEUE_TOKEN: "" }),
    { QUEUE: createMockKV(), GITHUB_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET },
    {},
  ]) {
    const resNoToken = await worker.fetch(makeQueueRequest(), envNoToken);
    assert.equal(resNoToken.status, 500);
  }

  // Valid token -> 200
  const resOk = await worker.fetch(makeQueueRequest(), env);
  assert.equal(resOk.status, 200);
  assert.equal(resOk.headers.get("content-type"), "application/json");
  assert.deepEqual(await resOk.json(), { events: [], latestSeq: 0 });
});

test("8. GET /queue filters by since, returns latestSeq, omits delivery, and rejects invalid since", async () => {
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

  // Omitted since -> treated as 0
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

  // since=0 -> all events (seq 1, 2, 3)
  const resSince0 = await worker.fetch(makeQueueRequest({ since: 0 }), env);
  assert.equal(resSince0.status, 200);
  const bodySince0 = await resSince0.json();
  assert.equal(bodySince0.latestSeq, 3);
  assert.deepEqual(
    bodySince0.events.map((e) => e.seq),
    [1, 2, 3],
  );

  // since=1 -> seq 2, 3
  const resSince1 = await worker.fetch(makeQueueRequest({ since: 1 }), env);
  assert.equal(resSince1.status, 200);
  const bodySince1 = await resSince1.json();
  assert.equal(bodySince1.latestSeq, 3);
  assert.deepEqual(
    bodySince1.events.map((e) => e.seq),
    [2, 3],
  );

  // since=3 and since > latestSeq -> empty events, latestSeq still 3
  const resSince3 = await worker.fetch(makeQueueRequest({ since: 3 }), env);
  assert.equal(resSince3.status, 200);
  assert.deepEqual(await resSince3.json(), { events: [], latestSeq: 3 });

  const resSinceFuture = await worker.fetch(
    makeQueueRequest({ since: 999 }),
    env,
  );
  assert.equal(resSinceFuture.status, 200);
  assert.deepEqual(await resSinceFuture.json(), { events: [], latestSeq: 3 });

  // Max safe integer is allowed; exceeding Number.MAX_SAFE_INTEGER -> 400
  const resMaxSafe = await worker.fetch(
    makeQueueRequest({ since: "9007199254740991" }),
    env,
  );
  assert.equal(resMaxSafe.status, 200);

  // Invalid since values -> 400
  for (const badSince of ["-1", "abc", "1.5", "", "1e2", " 1", "9007199254740992"]) {
    const resBad = await worker.fetch(
      makeQueueRequest({ since: badSince }),
      env,
    );
    assert.equal(resBad.status, 400, `Expected 400 for since=${JSON.stringify(badSince)}`);
    assert.equal(resBad.headers.get("content-type"), "application/json");
  }
});

test("8b. Corrupted KV value returns 500 without crashing or overwriting KV", async () => {
  for (const corruptedValue of ["{not-json", '{"not":"array"}', '[{"seq":"bad"}]']) {
    const env = createEnv({
      QUEUE: createMockKV({ events: corruptedValue }),
    });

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
    assert.equal(env.QUEUE.stats.putCount, 0);
    assert.equal(env.QUEUE.store.get("events"), corruptedValue);
  }
});

test("8c. KV put exception returns 500 and does not leak exception message in response", async () => {
  const secretInternalError = "KV PUT failed: 429 Too Many Requests (internal-detail-9999)";
  const mockKv = createMockKV();
  mockKv.put = async () => {
    throw new Error(secretInternalError);
  };
  const env = createEnv({ QUEUE: mockKv });

  const res = await worker.fetch(
    await makeWebhookRequest({
      payload: {
        action: "opened",
        repository: { full_name: ALLOWED_REPO },
        issue: { number: 1, title: "Rate limit test" },
      },
      event: "issues",
      delivery: "d-kv-put-error",
    }),
    env,
  );

  assert.equal(res.status, 500);
  assert.equal(res.headers.get("content-type"), "application/json");
  const rawText = await res.text();
  assert.equal(rawText.includes(secretInternalError), false);
  assert.equal(rawText.includes("429"), false);
  assert.equal(rawText.includes("internal-detail-9999"), false);
  assert.deepEqual(JSON.parse(rawText), {
    ok: false,
    error: "Internal Server Error",
  });
});

test("9. GET /health returns only { ok: true } without auth; unknown paths return 404; method mismatch returns 405", async () => {
  // GET /health works without secrets or auth and leaks nothing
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

  // Unknown paths -> 404
  for (const path of ["/", "/unknown", "/webhook/extra", "/queue/"]) {
    const res = await worker.fetch(
      new Request(`https://example.workers.dev${path}`, { method: "GET" }),
      env,
    );
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("content-type"), "application/json");
  }

  // Method mismatches -> 405 with Allow header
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
