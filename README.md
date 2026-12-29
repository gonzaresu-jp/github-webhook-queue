# GitHub Webhook Queue Worker (Cloudflare Worker)

> A lightweight Cloudflare Worker that receives GitHub webhooks, verifies HMAC signatures, and queues sanitized event summaries in Cloudflare KV for polling clients.

対象リポジトリの GitHub Webhook イベントを検証・要約し、Cloudflare KV (`QUEUE`) に軽量キューとして保持する Cloudflare Worker です。クライアント側（AI エージェントや定期実行フック等）は Bearer 認証付き `GET /queue` で差分イベントを取得できます。

## 構成図

```text
+--------+   POST /webhook    +--------------------+   put("events")   +---------------+
| GitHub | -----------------> | Cloudflare Worker  | ----------------> | Cloudflare KV |
+--------+  (HMAC SHA-256)    +--------------------+                   |  (QUEUE)      |
                                        ^                              +---------------+
                                        | GET /queue?since=<seq>
                                        | (Bearer token, 1分間隔で確認)
                              +---------+----------+
                              | AIエージェント /   |
                              | ローカル hook 等   |
                              +--------------------+
```

## 背景

- **DS-Lite 等の環境で自宅サーバーに Webhook を直接受けにくい**: IPv4 over IPv6（DS-Lite 等）環境ではグローバル IPv4 ポートの開放が難しく、GitHub からの Webhook を自宅マシンへ直接届ける構成が取りづらい課題があります。Cloudflare Worker をエッジの受信口に置くことで、自宅側にポートを開けずに Webhook を受け取れます。
- **GitHub API ポーリングの削減**: 複数リポジトリに対して高頻度で GitHub API をポーリングする代わりに、Webhook で変更イベントだけを軽量な KV キューに溜め、ローカル側は 1 分間隔で `GET /queue` を確認するだけで済むようにします。

## 必要な Binding・環境変数・Secret

| 種別 | 名前 | 必須 | 用途 |
|------|------|------|------|
| KV Namespace Binding | `QUEUE` | 必須 | 単一キー `events` に要約イベント配列（最大 200 件）を JSON 配列で保存（未設定時は `500` で fail closed） |
| Secret | `GITHUB_WEBHOOK_SECRET` | 必須 | GitHub Webhook の HMAC SHA-256 署名検証用シークレット（未設定時は `500` で fail closed） |
| Secret | `QUEUE_TOKEN` | 必須 | `GET /queue` の `Authorization: Bearer <token>` 認証用トークン（未設定時は `500` で fail closed） |
| Var または Secret | `ALLOWED_REPOS` | 必須 | 受理するリポジトリのカンマ区切りリスト（例: `example-org/example-repo,example-org/another-repo`）。前後の空白は trim し、空要素は除外。`repository.full_name` との完全一致（大文字小文字区別）で判定。**未設定・空文字・空白/カンマのみの場合は設定漏れ防止のため `ping` を含め `500` で fail closed** |

※ `GITHUB_WEBHOOK_SECRET` と `QUEUE_TOKEN` はソースコードや `wrangler.jsonc` に絶対に記載せず、`wrangler secret put` で登録してください。

## デプロイ手順

### 1. Wrangler を使ったデプロイ（推奨）

1. KV Namespace を作成し、発行された ID を取得します:
   ```bash
   npx wrangler kv namespace create QUEUE
   ```
2. `wrangler.jsonc` を作成します（`<YOUR_KV_NAMESPACE_ID>` と `ALLOWED_REPOS` は自身の環境に合わせて置き換えてください）:
   ```jsonc
   {
     "name": "github-webhook-queue",
     "main": "worker.js",
     "compatibility_date": "2026-12-30",
     "kv_namespaces": [
       {
         "binding": "QUEUE",
         "id": "<YOUR_KV_NAMESPACE_ID>"
       }
     ],
     "vars": {
       "ALLOWED_REPOS": "example-org/example-repo,example-org/another-repo"
     },
     "observability": {
       "enabled": true,
       "logs": { "enabled": true, "head_sampling_rate": 1 },
       "traces": { "enabled": true, "head_sampling_rate": 0.01 }
     }
   }
   ```
   ※ `ALLOWED_REPOS` にプライベートリポジトリ名を含めたい場合は、`vars` ではなく `npx wrangler secret put ALLOWED_REPOS` で Secret として登録することもできます。
3. Secret を設定します（値は対話入力で設定し、リポジトリに保存しないこと）:
   ```bash
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put QUEUE_TOKEN
   ```
4. デプロイします:
   ```bash
   npx wrangler deploy
   ```

#### 代替手段: `deploy.py` による Cloudflare API 直接デプロイ

Wrangler を使わず Python 標準ライブラリのみで Cloudflare API へ直接アップロードしたい場合は、同梱の `deploy.py` を利用できます。以下の環境変数を設定した上で `python3 deploy.py` を実行してください（未設定の必須変数がある場合はエラー終了し、シークレット値は一切出力しません）。

- 必須: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `KV_NAMESPACE_ID`, `GITHUB_WEBHOOK_SECRET`, `QUEUE_TOKEN`, `ALLOWED_REPOS`
- 任意: `WORKER_NAME`（既定: `github-webhook-queue`）、`COMPATIBILITY_DATE`（既定: `2026-12-30`）

### 2. GitHub Webhook の登録

対象リポジトリの **Settings → Webhooks → Add webhook** から以下を設定します。

- **Payload URL**: `https://<your-worker-subdomain>.workers.dev/webhook`
- **Content type**: `application/json`
- **Secret**: `GITHUB_WEBHOOK_SECRET` に設定したものと同一の値
- **Which events would you like to trigger this webhook?**: **「Let me select individual events.」** を選択し、**必要なイベントだけに絞って**登録してください。

> **イベント絞り込みの注意**: KV の同一キー書き込み制限（1 秒 1 回）および同時書き込み競合を避けるため、全イベント購読（"Send me everything."）は避けてください。特に CI が頻繁に動くリポジトリでは `workflow_job` / `check_run` 等が 1 回の push で大量に同時発火します。
>
> **推奨イベント例**（この中から必要なものだけ選択）:
> `pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `issues`, `push`, `workflow_run`, `check_run`

## 無料枠の見込み

Cloudflare の無料プラン（Workers Free）での利用見込みは以下の通りです（最新の制限値は [Cloudflare 公式ドキュメント](https://developers.cloudflare.com/workers/platform/pricing/) を確認してください）。

- **Cloudflare Workers 無料枠**: 10 万リクエスト / 日
- **Cloudflare KV 無料枠**: 読み取り 10 万回 / 日、書き込み 1,000 回 / 日程度
- **1 分間隔でのキュー確認（`GET /queue`）**: 60 回/時 × 24 時間 = **約 1,440 回 / 日**（Worker リクエスト・KV 読み取りとも無料枠の約 1.4%）
- 個人・小規模リポジトリの Webhook 書き込み（数十〜数百件 / 日）と組み合わせても、無料枠の範囲内で十分に運用可能です。

## 注意点・制約（KV 競合・書き込み制限・整合性）

本 Worker はシンプルさを優先し、単一の KV キー `events` に対して read-modify-write を行っています。運用上、以下の制約に留意してください。

- **同時配送による稀な欠落（ロストアップデート）**: 複数の Webhook がほぼ同時に到着すると、同一キー `events` に対する read-modify-write が競合し、後勝ち上書き（last-write-wins）によって先に書かれたイベントが稀に失われることがあります。
- **同一 KV キーの書き込み制限（1 秒 1 回）**: Cloudflare KV は同一キーへの書き込みが 1 秒あたり 1 回までに制限されています。超過すると KV 側で 429 例外が発生し、イベントが保存されないまま `POST /webhook` は `500` を返します。
- **GitHub からの自動再送なし**: GitHub Webhook は配信失敗（`500` 等）時に自動リトライを行いません。失敗したイベントは手動で再送しない限り欠落します。
- **保険ポーリングの併用推奨**: 上記の欠落リスクを補うため、クライアント側では 1 分間隔の `GET /queue` 確認に加えて、**1 時間間隔などの低頻度な従来ポーリング（GitHub API による状態確認）を保険として併用する**運用を推奨します。
- **結果整合性（Eventual Consistency）**: Cloudflare KV は結果整合性のため、直前の書き込みが反映される前の古い値を読んで重複排除漏れや `seq` の巻き戻し・欠落が起きる可能性があります。
- **重複排除の範囲**: `X-GitHub-Delivery` による重複排除は、KV に保持中の **直近 200 件の範囲内のみ** 有効です。200 件を超えて古いイベントが押し出された後に同じ `delivery` が再送された場合は新規イベントとして採番されます。
- **Durable Objects への移行案**: イベント欠落を許容できない場合や、高頻度リポジトリ・厳密な順序保証・強整合性が必要になった場合は、単一ライターで処理を直列化できる **Durable Objects**（または Queues + D1 / Durable Objects）への移行を検討してください。

## API 仕様

全エンドポイントとも JSON 応答（`content-type: application/json`、`cache-control: no-store`）を返します。

- 未知のパス: `404`
- 既知のパスで許可されていない HTTP メソッド: `405`（`Allow` ヘッダを付与）

### `POST /webhook`

GitHub Webhook を受信します。処理順序は以下の通りです。

1. `env.GITHUB_WEBHOOK_SECRET`、`env.QUEUE`、`env.ALLOWED_REPOS`（trim・空要素除外後に 1 件以上）の存在確認（いずれか未設定・空の場合は `ping` を含め `500` で fail closed、保存しない）
2. ボディ読み込み前のヘッダ検証:
   - `X-Hub-Signature-256` の形式確認（`sha256=<64桁hex>`）。欠落・形式不正はボディを読み込まず `401`（保存しない）
   - `Content-Length` ヘッダが指定されている場合、非負整数でない不正値はボディを読み込まず `400`、25MB（`25 * 1024 * 1024` バイト）を超える場合はボディを読み込まず `413`（`Payload Too Large`）で拒否。`Content-Length` 欠落時はストリーム読み込み時に 25MB 上限を強制し、超過時は読み込みを中断して `413` を返却
3. 生ボディ（raw bytes）に対する HMAC SHA-256 署名検証（WebCrypto `crypto.subtle` で検証し timing-safe 比較）。不一致は `401`（保存しない）
4. UTF-8 デコード & JSON パース（失敗または JSON オブジェクト以外は `400`）
5. `repository.full_name` の allowlist 判定（完全一致・大文字小文字区別。allowlist 外・欠落は `202`、保存しない）
6. `X-GitHub-Event: ping` の場合は保存せず `200`（`{ "ok": true, "event": "ping" }`）
7. KV (`events`) を読み込み、`X-GitHub-Delivery` による重複排除を実施（既存の `delivery` と一致した場合は保存せず `200` `{ "ok": true, "duplicate": true, "seq": <existingSeq> }`）
8. イベントを要約して `seq = 配列内の最大seq + 1`（初回は `1`）を採番し、上限 200 件（超過時は古いものから削除）で KV に保存し、`200` `{ "ok": true, "seq": <number> }` を返却

#### 保存する要約フィールド

秘密情報や本文（`body` 全文など）は保存しません。KV には以下の要約フィールドと重複排除用 `delivery`（`X-GitHub-Delivery`、欠落時は `null`）のみ保存します。

- `seq`: 単調増加する連番（初回 `1`、配列内の最大 `seq` + 1 で採番）
- `ts`: 受信時刻（ISO8601 UTC）
- `repo`: `repository.full_name`
- `event`: `X-GitHub-Event`（欠落時は `null`）
- `action`: `payload.action`。Unicode コードポイント単位で 100 文字に切り詰め（無ければ `null`）
- `number`: `pull_request` / `issue` / `discussion` の `number` または `workflow_run.run_number`（無ければ `null`）
- `title`: 対象オブジェクトのタイトル（`release` は `name` → `tag_name`、`push` は `head_commit.message` の 1 行目 → `ref`）。Unicode コードポイント単位で 120 文字に切り詰め（無ければ `null`）
- `url`: 対象オブジェクトの `html_url` を優先（コメント/レビュー付きイベントおよび `commit_comment` 等のフォールバック経路でも `comment.html_url` / `review.html_url` を優先、`push` は `compare` / `head_commit.url`、最終フォールバックは `repository.html_url`）。Unicode コードポイント単位で 2048 文字に切り詰め（無ければ `null`）
- `sender`: `payload.sender.login`。Unicode コードポイント単位で 100 文字に切り詰め（無ければ `null`）

### `GET /queue?since=<seq>`

- `Authorization: Bearer <QUEUE_TOKEN>` 必須（SHA-256 ハッシュ後に timing-safe 比較）。欠落・形式不正・不一致は `401`。`QUEUE_TOKEN` 未設定時は `500` で fail closed。
- `since` は非負整数（省略時は `0`）。数値でない・負数・小数・空文字・`Number.MAX_SAFE_INTEGER` 超過などは `400`。
- 応答（`200`）:
  ```json
  {
    "events": [
      {
        "seq": 1,
        "ts": "2026-12-30T00:00:00.000Z",
        "repo": "example-org/example-repo",
        "event": "issues",
        "action": "opened",
        "number": 1,
        "title": "Example issue",
        "url": "https://github.com/example-org/example-repo/issues/1",
        "sender": "octocat"
      }
    ],
    "latestSeq": 1
  }
  ```
- KV 内に保持している `delivery` フィールドは応答から除外されます。
- KV が空の場合は `200` で `{ "events": [], "latestSeq": 0 }` を返します。
- `latestSeq` は KV 配列内の最大 `seq` を返します。

#### ポーリング側の注意

- `latestSeq < since` となった場合は、KV の結果整合性やデータ初期化等による **巻き戻り** の兆候です。
- `events` が空でなく `events[0].seq > since + 1` となった場合は、保持上限 200 件の超過や KV 競合等による **取りこぼし（欠落）** の兆候です。
- ただし、KV の同時書き込み競合（後勝ち上書き）等で同じ `seq` が別イベントに **再利用** された場合は、`latestSeq` や `events[0].seq` の比較だけでは欠落を検出できない場合があります。

#### KV 破損時の挙動

KV の `events` キーに不正な JSON、配列以外の値、または不正な要素（正の整数 `seq` を持たない要素）が入っていた場合、**例外で落とさず `500`（`{ "ok": false, "error": "Queue storage is corrupted" }`）を返します**（`GET /queue`・`POST /webhook` 共通）。空配列として扱って上書きすると `seq` が `1` に巻き戻りポーリング側が後続イベントを取りこぼすため、fail closed で既存値を保護する設計としています。

### `GET /health`

認証不要。`200` で `{ "ok": true }` のみを返します（内部状態・設定有無・KV 状態は露出しません）。

## テスト実行方法

Node.js 標準の `node:test` を使用しており、外部依存はありません（Node.js 22 以降推奨）。

```bash
npm test
# または
node --test
```

## ライセンス

[MIT License](./LICENSE)
