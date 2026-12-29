const QUEUE_DO_NAME = "default";
const MAX_EVENTS = 200;
const MAX_TITLE_LENGTH = 120;
const MAX_EVENT_LENGTH = 100;
const MAX_ACTION_LENGTH = 100;
const MAX_SENDER_LENGTH = 100;
const MAX_URL_LENGTH = 2048;
const MAX_BODY_BYTES = 512 * 1024;
const DEDUP_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEDUP_CLEANUP_LIMIT = 64;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
const DO_BATCH_LIMIT = 128;

const META_KEY = "meta";
const EVENT_KEY_PREFIX = "ev:";
const DEDUP_HASH_PREFIX = "dedup_hash:";
const DEDUP_DELIVERY_PREFIX = "dedup_delivery:";
const DEDUP_EXP_PREFIX = "dedup_exp:";
const RATE_LIMIT_PREFIX = "rl:";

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

function bytesToHex(bytes) {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function sha256Hex(input) {
  const data = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

function padInt(value) {
  return String(value).padStart(16, "0");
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

function parseOptionalInt(raw, { defaultValue, min }) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: defaultValue };
  }
  if (typeof raw === "number") {
    if (Number.isSafeInteger(raw) && raw >= min) {
      return { ok: true, value: raw };
    }
    return { ok: false, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, value: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: defaultValue };
  }
  if (!NON_NEGATIVE_INT_RE.test(trimmed)) {
    return { ok: false, value: null };
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    return { ok: false, value: null };
  }
  return { ok: true, value: parsed };
}

function parseInitialSeq(env) {
  return parseOptionalInt(env?.INITIAL_SEQ, { defaultValue: 0, min: 0 });
}

function parseRateLimitPerMinute(env) {
  return parseOptionalInt(env?.RATE_LIMIT_PER_MINUTE, {
    defaultValue: DEFAULT_RATE_LIMIT_PER_MINUTE,
    min: 1,
  });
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

function buildEventSummary({ repo, event, payload }) {
  // Intentionally extract only safe metadata fields; never persist body text or credentials.
  const target = extractTargetFields(payload, event);
  return {
    repo,
    event: truncateString(event, MAX_EVENT_LENGTH),
    action: truncateString(nonEmptyString(payload.action), MAX_ACTION_LENGTH),
    number: target.number,
    title: target.title,
    url: truncateString(target.url, MAX_URL_LENGTH),
    sender: truncateString(nonEmptyString(payload.sender?.login), MAX_SENDER_LENGTH),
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

function validateMeta(meta) {
  if (meta === undefined || meta === null) {
    return null;
  }
  if (
    !isPlainObject(meta) ||
    !Number.isSafeInteger(meta.latestSeq) ||
    meta.latestSeq < 0
  ) {
    throw new CorruptedQueueError("Stored DO queue metadata is malformed");
  }
  return meta;
}

function validateStoredEvent(item) {
  if (
    !isPlainObject(item) ||
    !Number.isSafeInteger(item.seq) ||
    item.seq < 1
  ) {
    throw new CorruptedQueueError("Stored DO queue contains malformed event entry");
  }
  return item;
}

function validateDedupEntry(entry) {
  if (entry === undefined || entry === null) {
    return null;
  }
  if (
    !isPlainObject(entry) ||
    !Number.isSafeInteger(entry.seq) ||
    entry.seq < 1 ||
    typeof entry.expiresAt !== "number" ||
    !Number.isFinite(entry.expiresAt)
  ) {
    throw new CorruptedQueueError("Stored DO dedup entry is malformed");
  }
  return entry;
}

function validateRateLimitRecord(record) {
  if (record === undefined || record === null) {
    return [];
  }
  if (
    !isPlainObject(record) ||
    !Array.isArray(record.timestamps) ||
    !record.timestamps.every((t) => typeof t === "number" && Number.isFinite(t))
  ) {
    throw new CorruptedQueueError("Stored DO rate limit record is malformed");
  }
  return record.timestamps;
}

function getQueueStub(env) {
  if (
    !env?.QUEUE_DO ||
    typeof env.QUEUE_DO.idFromName !== "function" ||
    typeof env.QUEUE_DO.get !== "function"
  ) {
    return null;
  }
  const id = env.QUEUE_DO.idFromName(QUEUE_DO_NAME);
  return env.QUEUE_DO.get(id);
}

/**
 * Single-instance SQLite-backed Durable Object that serializes webhook queue writes,
 * 7-day deduplication, per-repository rate limiting, and event retention.
 */
export class QueueDurableObject {
  #serialChain = Promise.resolve();
  #now;

  constructor(ctx, env, options = {}) {
    this.ctx = ctx;
    this.env = env;
    this.#now = typeof options.now === "function" ? options.now : () => Date.now();
  }

  async #runExclusive(fn) {
    const previous = this.#serialChain;
    let release;
    this.#serialChain = new Promise((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      if (typeof this.ctx?.blockConcurrencyWhile === "function") {
        let result;
        let caughtError;
        let hasError = false;
        await this.ctx.blockConcurrencyWhile(async () => {
          try {
            result = await fn();
          } catch (error) {
            caughtError = error;
            hasError = true;
          }
        });
        if (hasError) {
          throw caughtError;
        }
        return result;
      }
      return await fn();
    } finally {
      release();
    }
  }

  async #resolveCurrentLatestSeq(initialSeq) {
    const meta = validateMeta(await this.ctx.storage.get(META_KEY));
    if (meta !== null) {
      return meta.latestSeq;
    }

    const latestEvents = await this.ctx.storage.list({
      prefix: EVENT_KEY_PREFIX,
      reverse: true,
      limit: 1,
    });
    if (latestEvents.size > 0) {
      const latestEvent = validateStoredEvent(latestEvents.values().next().value);
      return latestEvent.seq;
    }

    return initialSeq;
  }

  async #deleteKeysInBatches(keys) {
    for (let i = 0; i < keys.length; i += DO_BATCH_LIMIT) {
      await this.ctx.storage.delete(keys.slice(i, i + DO_BATCH_LIMIT));
    }
  }

  async #trimExcessEvents() {
    const eventMap = await this.ctx.storage.list({ prefix: EVENT_KEY_PREFIX });
    const excessCount = eventMap.size - MAX_EVENTS;
    if (excessCount <= 0) {
      return;
    }

    const keysToDelete = [];
    for (const key of eventMap.keys()) {
      keysToDelete.push(key);
      if (keysToDelete.length >= excessCount) {
        break;
      }
    }
    await this.#deleteKeysInBatches(keysToDelete);
  }

  async #cleanupExpiredDedup(nowMs) {
    const expiredIndex = await this.ctx.storage.list({
      prefix: DEDUP_EXP_PREFIX,
      end: `${DEDUP_EXP_PREFIX}${padInt(nowMs + 1)}`,
      limit: DEDUP_CLEANUP_LIMIT,
    });
    if (expiredIndex.size === 0) {
      return;
    }

    const keysToDelete = [...expiredIndex.keys()];
    const uniqueTargetKeys = [...new Set(expiredIndex.values())];
    const currentTargets = await this.ctx.storage.get(uniqueTargetKeys);

    for (const targetKey of uniqueTargetKeys) {
      const current = currentTargets.get(targetKey);
      if (
        current !== undefined &&
        isPlainObject(current) &&
        typeof current.expiresAt === "number" &&
        current.expiresAt <= nowMs
      ) {
        keysToDelete.push(targetKey);
      }
    }

    await this.#deleteKeysInBatches(keysToDelete);
  }

  async #handleEnqueue(payload) {
    const {
      summary,
      bodyHash,
      deliveryHash,
      initialSeq,
      rateLimitPerMinute,
    } = payload;

    return this.#runExclusive(async () => {
      const nowMs = this.#now();

      // 1. Validate queue state and compute baseline seq without rewinding.
      const currentLatestSeq = await this.#resolveCurrentLatestSeq(initialSeq);

      // 2. Check 7-day deduplication (body SHA-256 hash + optional delivery ID hash)
      //    before rate limiting so duplicates do not consume rate limit quota.
      const dedupHashKey = `${DEDUP_HASH_PREFIX}${bodyHash}`;
      const dedupDeliveryKey = deliveryHash
        ? `${DEDUP_DELIVERY_PREFIX}${deliveryHash}`
        : null;

      const hashEntry = validateDedupEntry(await this.ctx.storage.get(dedupHashKey));
      if (hashEntry !== null && hashEntry.expiresAt > nowMs) {
        return jsonResponse({ ok: true, duplicate: true, seq: hashEntry.seq }, 200);
      }

      if (dedupDeliveryKey !== null) {
        const deliveryEntry = validateDedupEntry(
          await this.ctx.storage.get(dedupDeliveryKey),
        );
        if (deliveryEntry !== null && deliveryEntry.expiresAt > nowMs) {
          return jsonResponse(
            { ok: true, duplicate: true, seq: deliveryEntry.seq },
            200,
          );
        }
      }

      // 3. Enforce per-repository sliding-window rate limit for new enqueues only.
      const rateLimitKey = `${RATE_LIMIT_PREFIX}${summary.repo}`;
      const existingTimestamps = validateRateLimitRecord(
        await this.ctx.storage.get(rateLimitKey),
      );
      const activeTimestamps = existingTimestamps.filter(
        (ts) => nowMs - ts < RATE_LIMIT_WINDOW_MS,
      );

      if (activeTimestamps.length >= rateLimitPerMinute) {
        const oldest = activeTimestamps.reduce(
          (min, ts) => (ts < min ? ts : min),
          activeTimestamps[0],
        );
        const retryAfterMs = Math.max(1, oldest + RATE_LIMIT_WINDOW_MS - nowMs);
        const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
        return jsonResponse(
          { ok: false, error: "Too Many Requests" },
          429,
          { "retry-after": String(retryAfterSeconds) },
        );
      }

      // 4. Allocate monotonic seq and atomically persist event, metadata, dedup, and rate limit.
      const nextSeq = currentLatestSeq + 1;
      if (!Number.isSafeInteger(nextSeq)) {
        throw new Error("Sequence number overflow");
      }

      const eventRecord = {
        seq: nextSeq,
        ts: new Date(nowMs).toISOString(),
        repo: summary.repo,
        event: summary.event,
        action: summary.action,
        number: summary.number,
        title: summary.title,
        url: summary.url,
        sender: summary.sender,
      };

      const expiresAt = nowMs + DEDUP_TTL_MS;
      const updates = {
        [META_KEY]: { latestSeq: nextSeq },
        [`${EVENT_KEY_PREFIX}${padInt(nextSeq)}`]: eventRecord,
        [dedupHashKey]: { seq: nextSeq, expiresAt },
        [`${DEDUP_EXP_PREFIX}${padInt(expiresAt)}:${dedupHashKey}`]: dedupHashKey,
        [rateLimitKey]: { timestamps: [...activeTimestamps, nowMs] },
      };

      if (dedupDeliveryKey !== null) {
        updates[dedupDeliveryKey] = { seq: nextSeq, expiresAt };
        updates[`${DEDUP_EXP_PREFIX}${padInt(expiresAt)}:${dedupDeliveryKey}`] =
          dedupDeliveryKey;
      }

      await this.ctx.storage.put(updates);

      // 5. Enforce 200-event retention cap and opportunistically clean up expired dedup keys.
      await this.#trimExcessEvents();
      await this.#cleanupExpiredDedup(nowMs);

      return jsonResponse({ ok: true, seq: nextSeq }, 200);
    });
  }

  async #handleEvents(url) {
    const since = Number(url.searchParams.get("since") ?? "0");
    const initialSeq = Number(url.searchParams.get("initialSeq") ?? "0");

    return this.#runExclusive(async () => {
      const baseLatestSeq = await this.#resolveCurrentLatestSeq(initialSeq);
      const listOptions = { prefix: EVENT_KEY_PREFIX };
      if (since > 0) {
        listOptions.startAfter = `${EVENT_KEY_PREFIX}${padInt(since)}`;
      }
      const eventMap = await this.ctx.storage.list(listOptions);

      const events = [];
      let maxEventSeq = 0;
      for (const item of eventMap.values()) {
        const validated = validateStoredEvent(item);
        if (validated.seq > maxEventSeq) {
          maxEventSeq = validated.seq;
        }
        if (validated.seq > since) {
          events.push(toPublicEvent(validated));
        }
      }

      const latestSeq = Math.max(baseLatestSeq, maxEventSeq);
      return jsonResponse({ events, latestSeq }, 200);
    });
  }

  async fetch(request) {
    try {
      const url = new URL(request.url);
      if (request.method === "POST" && url.pathname === "/enqueue") {
        const payload = await request.json();
        return await this.#handleEnqueue(payload);
      }
      if (request.method === "GET" && url.pathname === "/events") {
        return await this.#handleEvents(url);
      }
      return jsonResponse({ ok: false, error: "Not Found" }, 404);
    } catch (error) {
      if (error instanceof CorruptedQueueError) {
        console.error(
          JSON.stringify({
            message: "corrupted DO queue data",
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
          message: "unhandled DO error",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return jsonResponse({ ok: false, error: "Internal Server Error" }, 500);
    }
  }
}

async function handleWebhook(request, env) {
  const secret = env?.GITHUB_WEBHOOK_SECRET;
  if (typeof secret !== "string" || secret.length === 0) {
    console.error(
      JSON.stringify({ message: "GITHUB_WEBHOOK_SECRET is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const stub = getQueueStub(env);
  if (!stub) {
    console.error(
      JSON.stringify({ message: "QUEUE_DO Durable Object binding is not configured" }),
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

  const initialSeqResult = parseInitialSeq(env);
  if (!initialSeqResult.ok) {
    console.error(
      JSON.stringify({ message: "INITIAL_SEQ is invalid" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const rateLimitResult = parseRateLimitPerMinute(env);
  if (!rateLimitResult.ok) {
    console.error(
      JSON.stringify({ message: "RATE_LIMIT_PER_MINUTE is invalid" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  // Validate signature header format before reading the request body.
  const signatureHeader = request.headers.get("X-Hub-Signature-256");
  const providedSignatureBytes = parseSignatureHeader(signatureHeader);
  if (!providedSignatureBytes) {
    return jsonResponse({ ok: false, error: "Invalid signature" }, 401);
  }

  // Enforce 512 KiB payload size limit before reading the body when Content-Length is present.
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

  const [bodyHash, deliveryHash] = await Promise.all([
    sha256Hex(rawBodyBytes),
    delivery !== null ? sha256Hex(delivery) : Promise.resolve(null),
  ]);

  const summary = buildEventSummary({ repo, event, payload });

  const doRequest = new Request("https://queue-do/enqueue", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      summary,
      bodyHash,
      deliveryHash,
      initialSeq: initialSeqResult.value,
      rateLimitPerMinute: rateLimitResult.value,
    }),
  });

  return await stub.fetch(doRequest);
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

  const initialSeqResult = parseInitialSeq(env);
  if (!initialSeqResult.ok) {
    console.error(
      JSON.stringify({ message: "INITIAL_SEQ is invalid" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const stub = getQueueStub(env);
  if (!stub) {
    console.error(
      JSON.stringify({ message: "QUEUE_DO Durable Object binding is not configured" }),
    );
    return jsonResponse({ ok: false, error: "Server misconfigured" }, 500);
  }

  const doUrl = new URL("https://queue-do/events");
  doUrl.searchParams.set("since", String(since));
  doUrl.searchParams.set("initialSeq", String(initialSeqResult.value));

  return await stub.fetch(new Request(doUrl, { method: "GET" }));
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
            message: "corrupted DO queue data",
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
