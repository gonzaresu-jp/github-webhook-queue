#!/usr/bin/env python3
"""Deploy worker.js to Cloudflare Workers via the Cloudflare REST API.

Reads all configuration and secrets from environment variables.
Never prints secret values.
"""

import json
import os
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

REQUIRED_ENV_VARS = (
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "KV_NAMESPACE_ID",
    "GITHUB_WEBHOOK_SECRET",
    "QUEUE_TOKEN",
    "ALLOWED_REPOS",
)

DEFAULT_WORKER_NAME = "github-webhook-queue"
DEFAULT_COMPATIBILITY_DATE = "2026-12-30"


def build_multipart_body(boundary: str, parts: list[tuple[str, str | None, str, bytes]]) -> bytes:
    """Encode multipart/form-data payload from (name, filename, content_type, data) tuples."""
    chunks: list[bytes] = []
    boundary_bytes = boundary.encode("ascii")

    for name, filename, content_type, data in parts:
        chunks.append(b"--" + boundary_bytes + b"\r\n")
        disposition = f'Content-Disposition: form-data; name="{name}"'
        if filename is not None:
            disposition += f'; filename="{filename}"'
        chunks.append((disposition + "\r\n").encode("utf-8"))
        chunks.append(f"Content-Type: {content_type}\r\n\r\n".encode("utf-8"))
        chunks.append(data)
        chunks.append(b"\r\n")

    chunks.append(b"--" + boundary_bytes + b"--\r\n")
    return b"".join(chunks)


def main() -> int:
    missing = [name for name in REQUIRED_ENV_VARS if not os.environ.get(name, "").strip()]
    if missing:
        print(
            f"Error: Missing required environment variable(s): {', '.join(missing)}",
            file=sys.stderr,
        )
        return 1

    account_id = os.environ["CLOUDFLARE_ACCOUNT_ID"].strip()
    api_token = os.environ["CLOUDFLARE_API_TOKEN"].strip()
    kv_namespace_id = os.environ["KV_NAMESPACE_ID"].strip()
    github_webhook_secret = os.environ["GITHUB_WEBHOOK_SECRET"]
    queue_token = os.environ["QUEUE_TOKEN"]
    allowed_repos = os.environ["ALLOWED_REPOS"].strip()
    worker_name = os.environ.get("WORKER_NAME", DEFAULT_WORKER_NAME).strip() or DEFAULT_WORKER_NAME
    compatibility_date = (
        os.environ.get("COMPATIBILITY_DATE", DEFAULT_COMPATIBILITY_DATE).strip()
        or DEFAULT_COMPATIBILITY_DATE
    )

    if not any(part.strip() for part in allowed_repos.split(",")):
        print(
            "Error: ALLOWED_REPOS must contain at least one repository (e.g. 'example-org/example-repo').",
            file=sys.stderr,
        )
        return 1

    worker_path = Path(__file__).resolve().parent / "worker.js"
    if not worker_path.is_file():
        print(f"Error: Worker script not found at {worker_path}", file=sys.stderr)
        return 1

    worker_source = worker_path.read_bytes()

    metadata = {
        "main_module": "worker.js",
        "compatibility_date": compatibility_date,
        "bindings": [
            {
                "type": "kv_namespace",
                "name": "QUEUE",
                "namespace_id": kv_namespace_id,
            },
            {
                "type": "plain_text",
                "name": "ALLOWED_REPOS",
                "text": allowed_repos,
            },
            {
                "type": "secret_text",
                "name": "GITHUB_WEBHOOK_SECRET",
                "text": github_webhook_secret,
            },
            {
                "type": "secret_text",
                "name": "QUEUE_TOKEN",
                "text": queue_token,
            },
        ],
        "observability": {
            "enabled": True,
            "logs": {"enabled": True, "head_sampling_rate": 1},
            "traces": {"enabled": True, "head_sampling_rate": 0.01},
        },
    }

    boundary = f"----cf-worker-deploy-{uuid.uuid4().hex}"
    body = build_multipart_body(
        boundary,
        [
            ("metadata", None, "application/json", json.dumps(metadata).encode("utf-8")),
            ("worker.js", "worker.js", "application/javascript+module", worker_source),
        ],
    )

    url = (
        f"https://api.cloudflare.com/client/v4/accounts/"
        f"{account_id}/workers/scripts/{worker_name}"
    )
    req = urllib.request.Request(
        url,
        data=body,
        method="PUT",
        headers={
            "Authorization": f"Bearer {api_token}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )

    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            response_data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        print(f"Error: Cloudflare API returned HTTP {exc.code}.", file=sys.stderr)
        try:
            err_body = json.loads(exc.read().decode("utf-8"))
            for err in err_body.get("errors", []):
                code = err.get("code")
                message = err.get("message")
                print(f"  [{code}] {message}", file=sys.stderr)
        except Exception:
            pass
        return 1
    except urllib.error.URLError as exc:
        print(f"Error: Failed to reach Cloudflare API: {exc.reason}", file=sys.stderr)
        return 1

    if not response_data.get("success"):
        print("Error: Cloudflare API reported deployment failure.", file=sys.stderr)
        for err in response_data.get("errors", []):
            code = err.get("code")
            message = err.get("message")
            print(f"  [{code}] {message}", file=sys.stderr)
        return 1

    print(f"Deployed worker '{worker_name}' successfully.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
