const EVENTS_KEY = "events";
const MAX_EVENTS = 200;
const MAX_TITLE_LENGTH = 120;
const MAX_ACTION_LENGTH = 100;
const MAX_SENDER_LENGTH = 100;
const MAX_URL_LENGTH = 2048;
const MAX_BODY_BYTES = 25 * 1024 * 1024;

const ROUTE_METHODS = new Map([
  ["/webhook", "POST"],
  ["/queue", "GET"],
  ["/health", "GET"],
]);

const SIGNATURE_RE = /^sha256=([0-9a-fA-F]{64})$/;
const NON_NEGATIVE_INT_RE = /^\d+$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

class CorruptedQueueError extends Error {
  constructor(message) {
    super(message);
    this.name = "CorruptedQueueError";
  }
}

class PayloadTooLargeError extends Error {
  constructor(message = "Payload Too Large") {
    super(message);
    this.name = "PayloadTooLargeError";
  }
}

function jsonResponse(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function hexToBytes(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

function timingSafeEqualBytes(a, b) {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  // Prefer Cloudflare Workers' native constant-time comparison when available.
  // Falls back to a constant-time XOR loop in standard WebCrypto runtimes (e.g. Node.js tests).
  if (typeof crypto.subtle.timingSafeEqual === "function") {
    return crypto.subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function timingSafeEqualStrings(a, b) {
  // Hash both inputs to fixed 32-byte digests first so length differences are not leaked via timing.
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
    crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
  ]);
  return timingSafeEqualBytes(new Uint8Array(hashA), new Uint8Array(hashB));
}

function parseSignatureHeader(signatureHeader) {
  if (typeof signatureHeader !== "string") {
    return null;
  }
  const match = SIGNATURE_RE.exec(signatureHeader);
  if (!match) {
    return null;
  }
  return hexToBytes(match[1]);
}

async function verifyGitHubSignatureBytes(secret, rawBodyBytes, providedBytes) {
  const key = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const expectedSignature = await crypto.subtle.sign("HMAC", key, rawBodyBytes);
  return timingSafeEqualBytes(new Uint8Array(expectedSignature), providedBytes);
}

async function readBodyWithLimit(request, maxBytes) {
  if (!request.body) {
    return new Uint8Array(0);
  }
  const reader = request.body.getReader();
  const chunks = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function parseAllowedRepos(raw) {
  if (typeof raw !== "string") {
    return new Set();
  }
  const repos = new Set();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      repos.add(trimmed);
    }
  }
  return repos;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value) {
  if (typeof value !== "string") {
    return null;
  }
  return value.length > 0 ? value : null;
}

function firstLine(value) {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  const line = value.split(/\r?\n/, 1)[0];
  return line.length > 0 ? line : null;
}

function toNumberOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function truncateString(value, maxLength) {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  if (value.length <= maxLength) {
    return value;
  }
  let count = 0;
  let endIndex = 0;
  for (const ch of value) {
    if (count >= maxLength) {
      return value.slice(0, endIndex);
    }
    count += 1;
    endIndex += ch.length;
  }
  return value;
}

function extractTargetFields(payload, eventType) {
  const repoUrl = nonEmptyString(payload.repository?.html_url);
  const commentUrl = nonEmptyString(payload.comment?.html_url);

  if (isPlainObject(payload.pull_request)) {
    const pr = payload.pull_request;
    const reviewUrl = nonEmptyString(payload.review?.html_url);
    return {
      number: toNumberOrNull(pr.number),
      title: truncateString(nonEmptyString(pr.title), MAX_TITLE_LENGTH),
      url: commentUrl ?? reviewUrl ?? nonEmptyString(pr.html_url) ?? repoUrl,
    };
  }

  if (isPlainObject(payload.issue)) {
    const issue = payload.issue;
    return {
      number: toNumberOrNull(issue.number),
      title: truncateString(nonEmptyString(issue.title), MAX_TITLE_LENGTH),
      url: commentUrl ?? nonEmptyString(issue.html_url) ?? repoUrl,
    };
  }

  if (isPlainObject(payload.release)) {
    const release = payload.release;
    return {
      number: null,
      title: truncateString(
        nonEmptyString(release.name) ?? nonEmptyString(release.tag_name),
        MAX_TITLE_LENGTH,
      ),
      url: nonEmptyString(release.html_url) ?? repoUrl,
    };
  }

  if (isPlainObject(payload.discussion)) {
    const discussion = payload.discussion;
    return {
      number: toNumberOrNull(discussion.number),
      title: truncateString(nonEmptyString(discussion.title), MAX_TITLE_LENGTH),
      url: commentUrl ?? nonEmptyString(discussion.html_url) ?? repoUrl,
    };
  }

  if (isPlainObject(payload.workflow_run)) {
    const workflowRun = payload.workflow_run;
    return {
      number: toNumberOrNull(workflowRun.run_number),
      title: truncateString(
        nonEmptyString(workflowRun.display_title) ??
          nonEmptyString(workflowRun.name),
        MAX_TITLE_LENGTH,
      ),
      url: nonEmptyString(workflowRun.html_url) ?? repoUrl,
    };
  }

  if (isPlainObject(payload.workflow_job)) {
    const workflowJob = payload.workflow_job;
    return {
      number: null,
      title: truncateString(nonEmptyString(workflowJob.name), MAX_TITLE_LENGTH),
      url: nonEmptyString(workflowJob.html_url) ?? repoUrl,
    };
  }

  if (isPlainObject(payload.check_run)) {
    const checkRun = payload.check_run;
    return {
      number: null,
      title: truncateString(nonEmptyString(checkRun.name), MAX_TITLE_LENGTH),
      url: nonEmptyString(checkRun.html_url) ?? repoUrl,
    };
  }

  if (eventType === "push") {
    return {
      number: null,
      title: truncateString(
        firstLine(payload.head_commit?.message) ?? nonEmptyString(payload.ref),
        MAX_TITLE_LENGTH,
      ),
      url:
        nonEmptyString(payload.compare) ??
        nonEmptyString(payload.head_commit?.url) ??
        repoUrl,
    };
  }

  return {
    number: null,
    title: truncateString(nonEmptyString(payload.ref), MAX_TITLE_LENGTH),
    url: commentUrl ?? repoUrl,
  };
}

function summarizeEvent({ seq, ts, repo, event, payload, delivery }) {
  // Intentionally extract only safe metadata fields; never persist body text or credentials.
  const target = extractTargetFields(payload, event);
  return {
    seq,
    ts,
    repo,
    event,
    action: truncateString(nonEmptyString(payload.action), MAX_ACTION_LENGTH),
    number: target.number,
    title: target.title,
    url: truncateString(target.url, MAX_URL_LENGTH),
    sender: truncateString(nonEmptyString(payload.sender?.login), MAX_SENDER_LENGTH),
    delivery,
  };
}

function toPublicEvent(storedEvent) {
  return {
    seq: storedEvent.seq,
    ts: storedEvent.ts,
    repo: storedEvent.repo,
    event: storedEvent.event,
    action: storedEvent.action ?? null,
    number: storedEvent.number ?? null,
    title: storedEvent.title ?? null,
    url: storedEvent.url ?? null,
    sender: storedEvent.sender ?? null,
  };
}

function getMaxSeq(events) {
  let maxSeq = 0;
  for (const item of events) {
    if (item.seq > maxSeq) {
      maxSeq = item.seq;
    }
  }
  return maxSeq;
}

async function readEvents(queueKv) {
  const raw = await queueKv.get(EVENTS_KEY);
  if (raw === null || raw === undefined) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CorruptedQueueError("Stored KV queue value is not valid JSON");
  }

  if (!Array.isArray(parsed)) {
    throw new CorruptedQueueError("Stored KV queue value is not a JSON array");
  }

  for (const item of parsed) {
    if (
      !isPlainObject(item) ||
      !Number.isSafeInteger(item.seq) ||
      item.seq < 1
    ) {
      throw new CorruptedQueueError("Stored KV queue contains malformed event entry");
    }
  }

  return parsed;
}

async function handleWebhook(request, env) {
  const secret = env?.GITHUB_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    console.error(
      JSON.stringify({ message: "GITHUB_WEBHOOK_SECRET is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  if (!env?.QUEUE || typeof env.QUEUE.get !== "function" || typeof env.QUEUE.put !== "function") {
    console.error(
      JSON.stringify({ message: "QUEUE KV binding is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const allowedRepos = parseAllowedRepos(env?.ALLOWED_REPOS);
  if (allowedRepos.size === 0) {
    console.error(
      JSON.stringify({ message: "ALLOWED_REPOS is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  // Validate signature header format before reading the request body.
  const signatureHeader = request.headers.get("X-Hub-Signature-256");
  const providedSignatureBytes = parseSignatureHeader(signatureHeader);
  if (!providedSignatureBytes) {
    return jsonResponse({ ok: false, error: "Invalid signature" }, 401);
  }

  // Enforce payload size limit before reading the body when Content-Length is present.
  // Missing Content-Length is allowed and guarded by the streaming byte limit below.
  const contentLengthHeader = request.headers.get("Content-Length");
  if (contentLengthHeader !== null) {
    if (!NON_NEGATIVE_INT_RE.test(contentLengthHeader)) {
      return jsonResponse(
        { ok: false, error: "Invalid Content-Length header" },
        400,
      );
    }
    if (Number(contentLengthHeader) > MAX_BODY_BYTES) {
      return jsonResponse({ ok: false, error: "Payload Too Large" }, 413);
    }
  }

  let rawBodyBytes;
  try {
    rawBodyBytes = await readBodyWithLimit(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return jsonResponse({ ok: false, error: "Payload Too Large" }, 413);
    }
    throw error;
  }

  const validSignature = await verifyGitHubSignatureBytes(
    secret,
    rawBodyBytes,
    providedSignatureBytes,
  );
  if (!validSignature) {
    return jsonResponse({ ok: false, error: "Invalid signature" }, 401);
  }

  let payload;
  try {
    const rawText = textDecoder.decode(rawBodyBytes);
    payload = JSON.parse(rawText);
  } catch {
    return jsonResponse({ ok: false, error: "Invalid JSON payload" }, 400);
  }

  if (!isPlainObject(payload)) {
    return jsonResponse({ ok: false, error: "Invalid JSON payload" }, 400);
  }

  const repo = nonEmptyString(payload.repository?.full_name);
  if (!repo || !allowedRepos.has(repo)) {
    return jsonResponse(
      { ok: true, ignored: true, reason: "repository_not_allowed" },
      202,
    );
  }

  const rawEventHeader = request.headers.get("X-GitHub-Event");
  const event = rawEventHeader ? rawEventHeader.trim() || null : null;
  if (event === "ping") {
    return jsonResponse({ ok: true, event: "ping" }, 200);
  }

  const rawDeliveryHeader = request.headers.get("X-GitHub-Delivery");
  const delivery = rawDeliveryHeader ? rawDeliveryHeader.trim() || null : null;

  // KV read-modify-write 競合および書き込みレート制限に関する注意:
  // - Cloudflare KV は同一キー（`events`）への書き込みが 1 秒あたり 1 回までに制限されており、
  //   超過すると 429 例外が発生してイベントが保存されず本エンドポイントは 500 を返す。
  // - GitHub は失敗した Webhook 配信を自動再送しないため、500 となったイベントは手動再送しない限り欠落する。
  // - 1 回の push でも push / workflow_run / workflow_job / check_run 等の複数イベントが同時到着しうるため、
  //   購読イベントは必要最小限に絞る運用を前提としている。
  // - 複数の webhook が同時配送された場合、同一キー `events` に対する read-modify-write が
  //   競合し、後勝ち上書き（last-write-wins）によって先に書かれたイベントが失われうる。
  // - Cloudflare KV は結果整合性（eventual consistency）のため、直前の書き込みが反映される前の
  //   古い値を読んで重複排除漏れや seq の巻き戻し・欠落が起きる可能性がある。
  // - 本 Worker は低頻度・個人/小規模リポジトリ監視用途のため、この制約を許容して単一 KV キーで
  //   シンプルに実装している。欠落を許容できない場合や厳密な順序保証・強整合性が必要になった場合は、
  //   単一ライターで直列化できる Durable Object（または Queues + D1/DO）へ移行すること。
  const events = await readEvents(env.QUEUE);

  if (delivery !== null) {
    const existing = events.find((item) => item.delivery === delivery);
    if (existing) {
      return jsonResponse(
        { ok: true, duplicate: true, seq: existing.seq },
        200,
      );
    }
  }

  const lastSeq = getMaxSeq(events);
  const nextSeq = lastSeq + 1;
  const entry = summarizeEvent({
    seq: nextSeq,
    ts: new Date().toISOString(),
    repo,
    event,
    payload,
    delivery,
  });

  const updatedEvents =
    events.length >= MAX_EVENTS
      ? [...events.slice(events.length - MAX_EVENTS + 1), entry]
      : [...events, entry];

  await env.QUEUE.put(EVENTS_KEY, JSON.stringify(updatedEvents));

  return jsonResponse({ ok: true, seq: nextSeq }, 200);
}

async function handleQueue(request, env, url) {
  const expectedToken = env?.QUEUE_TOKEN;
  if (typeof expectedToken !== "string" || expectedToken.length === 0) {
    console.error(
      JSON.stringify({ message: "QUEUE_TOKEN is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const authHeader = request.headers.get("Authorization");
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return jsonResponse(
      { ok: false, error: "Unauthorized" },
      401,
      { "www-authenticate": "Bearer" },
    );
  }

  const providedToken = authHeader.slice("Bearer ".length);
  if (
    providedToken.length === 0 ||
    !(await timingSafeEqualStrings(providedToken, expectedToken))
  ) {
    return jsonResponse(
      { ok: false, error: "Unauthorized" },
      401,
      { "www-authenticate": "Bearer" },
    );
  }

  const sinceParam = url.searchParams.get("since");
  let since = 0;
  if (sinceParam !== null) {
    if (!NON_NEGATIVE_INT_RE.test(sinceParam)) {
      return jsonResponse(
        { ok: false, error: "Invalid since parameter" },
        400,
      );
    }
    const parsedSince = Number(sinceParam);
    if (!Number.isSafeInteger(parsedSince) || parsedSince < 0) {
      return jsonResponse(
        { ok: false, error: "Invalid since parameter" },
        400,
      );
    }
    since = parsedSince;
  }

  if (!env?.QUEUE || typeof env.QUEUE.get !== "function") {
    console.error(
      JSON.stringify({ message: "QUEUE KV binding is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const events = await readEvents(env.QUEUE);
  const latestSeq = getMaxSeq(events);
  const filteredEvents = events
    .filter((item) => item.seq > since)
    .map(toPublicEvent);

  return jsonResponse({ events: filteredEvents, latestSeq }, 200);
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const allowedMethod = ROUTE_METHODS.get(url.pathname);

      if (!allowedMethod) {
        return jsonResponse({ ok: false, error: "Not Found" }, 404);
      }

      if (request.method !== allowedMethod) {
        return jsonResponse(
          { ok: false, error: "Method Not Allowed" },
          405,
          { allow: allowedMethod },
        );
      }

      if (url.pathname === "/health") {
        return jsonResponse({ ok: true }, 200);
      }

      if (url.pathname === "/webhook") {
        return await handleWebhook(request, env);
      }

      return await handleQueue(request, env, url);
    } catch (error) {
      if (error instanceof CorruptedQueueError) {
        console.error(
          JSON.stringify({
            message: "corrupted KV queue data",
            error: error.message,
          }),
        );
        return jsonResponse(
          { ok: false, error: "Queue storage is corrupted" },
          500,
        );
      }

      console.error(
        JSON.stringify({
          message: "unhandled error",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return jsonResponse({ ok: false, error: "Internal Server Error" }, 500);
    }
  },
};
