# GitHub Webhook Queue Worker (Cloudflare Worker + Durable Object)

> A lightweight Cloudflare Worker that receives GitHub webhooks, verifies HMAC signatures, deduplicates and rate-limits deliveries, and queues sanitized event summaries in a SQLite-backed Durable Object for polling clients.

対象リポジトリの GitHub Webhook イベントを検証・重複排除・レート制限・要約し、SQLite バックエンドの Durable Object（`QUEUE_DO` / `QueueDurableObject`）に軽量キューとして保持する Cloudflare Worker です。クライアント側（AI エージェントや定期実行フック等）は Bearer 認証付き `GET /queue` で差分イベントを取得できます。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/gonzaresu-jp/github-webhook-queue)

### ボタンでデプロイ（推奨）

1. 上の **Deploy to Cloudflare** ボタンを押して Cloudflare アカウントにログインします。
2. セットアップ画面で以下を入力し、デプロイします（Durable Object `QUEUE_DO` は自動プロビジョニングされます）:
   - `ALLOWED_REPOS`: 自分のリポジトリを `owner/repo` 形式・カンマ区切りで入力（例: `my-org/my-repo,my-org/another-repo`）
   - `GITHUB_WEBHOOK_SECRET`: ランダムな長い文字列（例: `openssl rand -hex 32`）
   - `QUEUE_TOKEN`: `GET /queue` 認証用のランダムな長い文字列（例: `openssl rand -hex 32`）
3. デプロイ完了後、発行された Worker の URL を確認し、`GET https://<worker>/health` が `{ "ok": true }` を返すことを確認します。
4. 対象リポジトリの **Settings → Webhooks → Add webhook** で GitHub Webhook を登録します（詳細は [GitHub Webhook の登録](#4-github-webhook-の登録) を参照）:
   - **Payload URL**: `https://<worker>/webhook`
   - **Content type**: `application/json`
   - **Secret**: ステップ 2 で入力した `GITHUB_WEBHOOK_SECRET` と同一の値
   - **Events**: **Let me select individual events.** を選び、必要なイベントのみ選択（推奨例: `pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `issues`, `push`, `workflow_run`, `check_run`）

## 構成図

```text
+--------+   POST /webhook    +--------------------+   stub.fetch()    +-------------------------+
| GitHub | -----------------> | Cloudflare Worker  | ----------------> | Durable Object (SQLite) |
+--------+  (HMAC SHA-256)    +--------------------+   (単一インスタンス |  QUEUE_DO               |
                                        ^               で直列化)       |  QueueDurableObject     |
                                        | GET /queue?since=<seq>       +-------------------------+
                                        | (Bearer token, 1分間隔で確認)
                              +---------+----------+
                              | AIエージェント /   |
                              | ローカル hook 等   |
                              +--------------------+
```

## 背景

- **DS-Lite 等の環境で自宅サーバーに Webhook を直接受けにくい**: IPv4 over IPv6（DS-Lite 等）環境ではグローバル IPv4 ポートの開放が難しく、GitHub からの Webhook を自宅マシンへ直接届ける構成が取りづらい課題があります。Cloudflare Worker をエッジの受信口に置くことで、自宅側にポートを開けずに Webhook を受け取れます。
- **GitHub API ポーリングの削減**: 複数リポジトリに対して高頻度で GitHub API をポーリングする代わりに、Webhook で変更イベントだけを軽量キューに溜め、ローカル側は 1 分間隔で `GET /queue` を確認するだけで済むようにします。
- **Durable Object による直列化と強整合性**: 単一インスタンスの Durable Object（`idFromName("default")`）で書き込みを直列化することで、CI バースト等の同時 Webhook 配送時にも `seq` の欠落や後勝ち上書きを防ぎます。

## 必要な Binding・環境変数・Secret

| 種別 | 名前 | 必須 | 用途 |
|------|------|------|------|
| Durable Object Binding | `QUEUE_DO` | 必須 | `QueueDurableObject`（SQLite バックエンド）へのバインディング。要約イベント（最大 200 件）、7 日間の重複排除状態、リポジトリ別レート制限状態を保持（未設定時は `500` で fail closed） |
| Secret | `GITHUB_WEBHOOK_SECRET` | 必須 | GitHub Webhook の HMAC SHA-256 署名検証用シークレット（未設定時は `500` で fail closed） |
| Secret | `QUEUE_TOKEN` | 必須 | `GET /queue` の `Authorization: Bearer <token>` 認証用トークン（未設定時は `500` で fail closed） |
| Var または Secret | `ALLOWED_REPOS` | 必須 | 受理するリポジトリのカンマ区切りリスト（例: `example-org/example-repo,example-org/another-repo`）。前後の空白は trim し、空要素は除外。`repository.full_name` との完全一致（大文字小文字区別）で判定。**未設定・空文字・空白/カンマのみの場合は設定漏れ防止のため `ping` を含め `500` で fail closed** |
| Var（任意） | `INITIAL_SEQ` | 任意 | 非負整数（既定: `0`）。Durable Object が空のときの `latestSeq` 初期値。KV 版等からの移行時に `seq` を継続させる用途で使用。既存 `seq` より小さい値で巻き戻すことはない。未設定・空文字は `0` 扱い。**不正値（負数・小数・非数値・安全整数超過等）は設定ミス検知のため `500` で fail closed** |
| Var（任意） | `RATE_LIMIT_PER_MINUTE` | 任意 | リポジトリごとの 1 分あたり新規 enqueue 上限（正の整数、既定: `60`）。未設定・空文字は既定値 `60` 扱い。**不正値（`0`・負数・小数・非数値・安全整数超過等）は設定ミス検知のため `500` で fail closed** |

※ `GITHUB_WEBHOOK_SECRET` と `QUEUE_TOKEN` はソースコードや `wrangler.jsonc` に絶対に記載せず、Deploy to Cloudflare のセットアップ画面や `wrangler secret put` で登録してください。

## デプロイ手順

### 1. Deploy to Cloudflare ボタンでデプロイ（推奨）

最も簡単な手順です。冒頭の **Deploy to Cloudflare** ボタンから Cloudflare のセットアップ画面を開き、`ALLOWED_REPOS`・`GITHUB_WEBHOOK_SECRET`・`QUEUE_TOKEN` を入力するだけで、Durable Object（`QUEUE_DO`）のプロビジョニングとデプロイまで自動で完了します。具体的なステップは [ボタンでデプロイ（推奨）](#ボタンでデプロイ推奨) を参照してください。

### 2. 手動デプロイ（代替手段）

#### Wrangler CLI を使ったデプロイ

1. リポジトリルートの [`wrangler.jsonc`](./wrangler.jsonc) の `vars.ALLOWED_REPOS` を自身の対象リポジトリ（`owner/repo` カンマ区切り）に合わせて編集します。
   - `ALLOWED_REPOS` にプライベートリポジトリ名を含めたい場合は、`vars` ではなく `npx wrangler secret put ALLOWED_REPOS` で Secret として登録することもできます。
   - ローカル開発（`npx wrangler dev`）で Secret を使う場合は、同梱の [`.dev.vars.example`](./.dev.vars.example) を `.dev.vars` にコピーして値を設定してください（`.dev.vars` は `.gitignore` 済みです）。
   - 一度デプロイした `migrations` の履歴（`tag: "v1"` 等）は Wrangler 管理上削除せずそのまま残してください。
2. Secret を設定します（値は対話入力で設定し、リポジトリに保存しないこと）:
   ```bash
   npx wrangler secret put GITHUB_WEBHOOK_SECRET
   npx wrangler secret put QUEUE_TOKEN
   ```
3. デプロイします:
   ```bash
   npm run deploy
   # または
   npx wrangler deploy
   ```
4. デプロイ後、`GET https://<your-worker-subdomain>.workers.dev/health` が `{ "ok": true }` を返すことを確認します。

#### `deploy.py` による Cloudflare API 直接デプロイ

Wrangler を使わず Python 標準ライブラリのみで Cloudflare API へ直接アップロードしたい場合は、同梱の `deploy.py` を利用できます。以下の環境変数を設定した上で `python3 deploy.py` を実行してください（未設定の必須変数がある場合はエラー終了し、シークレット値は一切出力しません）。

- 必須: `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`, `GITHUB_WEBHOOK_SECRET`, `QUEUE_TOKEN`, `ALLOWED_REPOS`
- 任意:
  - `WORKER_NAME`（既定: `github-webhook-queue`）
  - `COMPATIBILITY_DATE`（既定: `2025-04-01`）
  - `INITIAL_SEQ`（非負整数）
  - `RATE_LIMIT_PER_MINUTE`（正の整数）
  - `DO_MIGRATION_TAG`（既定: `v1`）
  - `SKIP_DO_MIGRATION`（`1` / `true` を指定すると `migrations` を省略。**初回 DO 作成デプロイ後は、`v1` マイグレーション再適用エラーを避けるため 2 回目以降の `deploy.py` 実行時に `SKIP_DO_MIGRATION=1` を指定してください**）

### 3. 旧 KV 版から Durable Object 版への移行手順（`INITIAL_SEQ`）

既存のクライアントが保持しているカーソル（`since`）を壊さず、連番 `seq` の逆転（クライアントの `since` 以下での採番によるイベント取りこぼし）を防ぐ移行手順です。

> **重要**: 旧 KV に残っている未読イベントは Durable Object 側へは引き継がれません。また、`latestSeq` 確認〜デプロイ完了までの間に旧 Worker が新規採番すると、確認時の `latestSeq` をそのまま `INITIAL_SEQ` に使った場合に新イベントの `seq` がクライアントの `since` 以下になり、検知されず失われる恐れがあります。そのため、**切替直前の読み切り・十分な余裕（例: `+1000`）を加えた `INITIAL_SEQ` の設定・切替後の保険ポーリング**を行ってください。

1. **切替直前に旧 KV の未読イベントを読み切る**: クライアント側で現行 Worker の `GET /queue?since=<現在のsince>` を実行して未読イベントをすべて処理し、最新の `latestSeq` を確認します（例: `latestSeq = 123`）。
2. **`INITIAL_SEQ` には確認値に十分な余裕（例: `+1000`）を足した値を必須で設定する**: 確認〜デプロイ間に旧 Worker が採番しうる件数を十分に上回る値（例: `123 + 1000 = 1123`）を `wrangler.jsonc` の `vars`（または `deploy.py` の環境変数）に設定します:
   ```jsonc
   "vars": {
     "ALLOWED_REPOS": "example-org/example-repo,example-org/another-repo",
     "INITIAL_SEQ": "1123"
   }
   ```
   ※ 余裕を取ることで移行直後の初回イベントだけ `seq` に飛びが発生します（例: クライアントの `since = 123` に対し、初回イベントが `seq = 1124` になる）。クライアント側で `events[0].seq > since + 1` を欠落判定している場合、この初回のみ誤検知が発生しうる点に留意してください。
3. Durable Object 版をデプロイします（`QUEUE_DO` バインディング + `migrations` `new_sqlite_classes: ["QueueDurableObject"]`）。
4. デプロイ直後の状態確認:
   - DO が空の状態で `GET /queue?since=123` を呼ぶと `{ "events": [], "latestSeq": 1123 }` が返り、クライアント側で巻き戻り検知（`latestSeq < since`）は発生しません。
   - 次の新規 Webhook は `seq = 1124` から採番されます。
5. **切替直後に保険ポーリングを 1 回実行する**: 旧 KV 読み切り〜デプロイ完了の切替ウィンドウ中に旧 KV へ書き込まれて引き継がれなかったイベントを取りこぼさないよう、デプロイ完了後にクライアント側で GitHub API による保険ポーリングを 1 回実行してください。
6. 移行完了後、`INITIAL_SEQ` は残したままでも削除しても構いません（DO にイベントが 1 件以上保存された後は永続化された `latestSeq` が使われ、より小さい `INITIAL_SEQ` や削除によって巻き戻ることはありません）。
7. 移行が安定したら、不要になった旧 KV Namespace は Cloudflare ダッシュボードまたは Wrangler から削除してください。

### 4. GitHub Webhook の登録

対象リポジトリの **Settings → Webhooks → Add webhook** から以下を設定します。

- **Payload URL**: `https://<your-worker-subdomain>.workers.dev/webhook`
- **Content type**: `application/json`
- **Secret**: `GITHUB_WEBHOOK_SECRET` に設定したものと同一の値
- **Which events would you like to trigger this webhook?**: **「Let me select individual events.」** を選択し、**必要なイベントだけに絞って**登録してください。

> **イベント絞り込みの推奨**: Durable Object 化により同時配送競合は解消されましたが、不要なイベントによる DO 書き込み消費やリポジトリ別レート制限（既定 60 件/分/repo）到達を避けるため、必要なイベントのみ購読することを推奨します。
>
> **推奨イベント例**（この中から必要なものだけ選択）:
> `pull_request`, `issue_comment`, `pull_request_review`, `pull_request_review_comment`, `issues`, `push`, `workflow_run`, `check_run`

## 無料枠の見込み

Cloudflare の無料プラン（Workers Free + Durable Objects SQLite バックエンド）での利用見込みは以下の通りです（最新の制限値は [Cloudflare 公式ドキュメント](https://developers.cloudflare.com/workers/platform/pricing/) および [Durable Objects Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) を確認してください）。

- **Cloudflare Workers 無料枠**: 10 万リクエスト / 日
- **Durable Objects（SQLite バックエンド）無料枠**:
  - リクエスト: 10 万リクエスト / 日
  - 実行時間: 13,000 GB-s / 日
  - SQLite 読み取り: 500 万行 / 日
  - SQLite 書き込み: 10 万行 / 日
  - ストレージ容量: 5 GB
- **1 分間隔でのキュー確認（`GET /queue`）**: 60 回/時 × 24 時間 = **約 1,440 回 / 日**（Worker・DO リクエストとも無料枠の約 1.4%）
- **Webhook 受信時の SQLite 書き込み行数の目安**: 1 件の新規 enqueue あたり **約 12 行**（メタデータ・イベント・重複排除エントリおよび期限インデックス・レート制限状態の書き込み、ならびに保持上限超過イベントや期限切れ重複排除キーの削除を含む目安）。無料枠の 10 万行 / 日では **約 8,000 件 / 日** が上限目安となります。
- 個人・小規模リポジトリの Webhook 受信（数十〜数百件 / 日）と組み合わせても、無料枠の範囲内で十分に運用可能です。

## 注意点・制約

- **KV 時代の同時配送欠落・1 秒 1 回書き込み制限・結果整合性は解消済み**: 単一インスタンスの Durable Object（SQLite バックエンド）で読み書きを直列化しているため、CI バースト等で複数 Webhook が同時到着しても後勝ち上書き（ロストアップデート）や `seq` 欠落・巻き戻しは発生しません。
- **ペイロード上限 512 KiB（超過時は `413`）**: `POST /webhook` は 512 KiB（524,288 バイト）を超えるリクエストボディを `413 Payload Too Large` で拒否します。巨大なコミットリスト等を含む 512 KiB 超の Webhook は拒否されて欠落しうる点に留意してください。
- **レート制限超過（`429`）と GitHub からの自動再送なし**: リポジトリごとの 1 分あたり上限（既定 60 件/分/repo）を超過すると `429 Too Many Requests`（`Retry-After` ヘッダ付き）を返します。**GitHub Webhook は `413` / `429` / `500` 等の配信失敗時に自動リトライを行わない**ため、超過したイベントは手動で Redeliver しない限り欠落します。
- **保険ポーリングの併用推奨**: 上記の `413` / `429` や一時的なネットワーク障害・保持上限（200 件）超過による取りこぼしを補うため、クライアント側では 1 分間隔の `GET /queue` 確認に加えて、**1 時間間隔などの低頻度な従来ポーリング（GitHub API による状態確認）を保険として併用する**運用を推奨します。
- **重複排除の範囲（7 日間）**: `X-GitHub-Delivery` の SHA-256 ハッシュおよび生ボディの SHA-256 ハッシュの双方を併用した重複排除が **7 日間** 有効です。GitHub の公式仕様では Redeliver 時は元の配信と同じ `X-GitHub-Delivery` で再送されますが、本文ハッシュも併用しているため、同一 `X-GitHub-Delivery` による再送でも、仮に別の `X-GitHub-Delivery` で同一本文が再送された場合でも二重登録されません。7 日経過後は同一本文でも再登録可能になり、期限切れの重複排除エントリは後続 enqueue 時に機会的に削除されます。

## API 仕様

全エンドポイントとも JSON 応答（`content-type: application/json`、`cache-control: no-store`）を返します。

- 未知のパス: `404`
- 既知のパスで許可されていない HTTP メソッド: `405`（`Allow` ヘッダを付与）

### `POST /webhook`

GitHub Webhook を受信します。処理順序は以下の通りです。

1. 環境・バインディング検証:
   - `env.GITHUB_WEBHOOK_SECRET`、`env.QUEUE_DO`、`env.ALLOWED_REPOS`（trim・空要素除外後に 1 件以上）の存在確認
   - `env.INITIAL_SEQ`（設定時は非負の安全整数）、`env.RATE_LIMIT_PER_MINUTE`（設定時は 1 以上の安全整数）の妥当性確認
   - いずれか未設定・不正の場合は `ping` を含め `500`（`{ "ok": false, "error": "Server misconfigured" }`）で fail closed（保存しない）
2. ボディ読み込み前のヘッダ検証:
   - `X-Hub-Signature-256` の形式確認（`sha256=<64桁hex>`）。欠落・形式不正はボディを読み込まず `401`（保存しない）
   - `Content-Length` ヘッダが指定されている場合、非負整数でない不正値はボディを読み込まず `400`、**512 KiB（`512 * 1024 = 524,288` バイト）**を超える場合はボディを読み込まず `413`（`{ "ok": false, "error": "Payload Too Large" }`）で拒否。`Content-Length` 欠落時や偽装時もストリーム読み込み中に 512 KiB 上限を強制し、超過時は読み込みを中断して `413` を返却
3. 生ボディ（raw bytes）に対する HMAC SHA-256 署名検証（WebCrypto `crypto.subtle` で検証し timing-safe 比較）。不一致は `401`（保存しない）
4. UTF-8 デコード & JSON パース（失敗または JSON オブジェクト以外は `400`）
5. `repository.full_name` の allowlist 判定（完全一致・大文字小文字区別。allowlist 外・欠落は `202` `{ "ok": true, "ignored": true, "reason": "repository_not_allowed" }`、保存せずレート制限にもカウントしない）
6. `X-GitHub-Event: ping` の場合は保存せずレート制限にもカウントせず `200`（`{ "ok": true, "event": "ping" }`）
7. Worker 側でイベントを要約（本文は DO へ渡さない）し、生ボディの SHA-256 ハッシュと `X-GitHub-Delivery` の SHA-256 ハッシュを計算して単一 Durable Object（`idFromName("default")`）へ送信
8. Durable Object 内の直列化されたクリティカルセクションで以下を実行:
   - **重複排除（7 日間）**: 生ボディ SHA-256 ハッシュ、または（存在する場合は）`X-GitHub-Delivery` ハッシュが 7 日以内の既存エントリと一致した場合、保存せずレート制限にもカウントせず `200` `{ "ok": true, "duplicate": true, "seq": <existingSeq> }` を返却
   - **リポジトリ別レート制限（スライディングウィンドウ 60 秒）**: 当該 `repo` の直近 60 秒間の新規 enqueue 件数が上限（既定 `60`、`RATE_LIMIT_PER_MINUTE` で変更可）に達している場合、保存せず重複排除エントリも登録せず `429` `{ "ok": false, "error": "Too Many Requests" }`（`Retry-After: <秒数>` ヘッダ付き）を返却
   - **採番・保存**: `seq = 現在の latestSeq + 1`（DO が空の場合は `INITIAL_SEQ + 1`）を採番してイベント・メタデータ・重複排除エントリ・レート制限状態を原子的（atomic）に保存し、保持上限 200 件を超えた古いイベントを削除・期限切れ重複排除エントリを機会的に掃除して `200` `{ "ok": true, "seq": <number> }` を返却

#### レート制限のカウント対象

- **カウントする**: allowlist 内の新規 enqueue 対象イベント（保存に成功したイベント）のみ
- **カウントしない**: `401` / `400` / `413`、allowlist 外（`202`）、`ping`（`200`）、重複排除ヒット（`200 duplicate: true`）、レート制限で拒否された `429` 自身

#### 保存する要約フィールド

秘密情報や本文（`body` 全文など）は保存しません。Durable Object には以下の要約フィールドのみ保存します。

- `seq`: 単調増加する連番（初回は `INITIAL_SEQ + 1`、以降 `latestSeq + 1`）
- `ts`: 受信時刻（ISO8601 UTC）
- `repo`: `repository.full_name`
- `event`: `X-GitHub-Event`。Unicode コードポイント単位で 100 文字に切り詰め（欠落時は `null`）
- `action`: `payload.action`。Unicode コードポイント単位で 100 文字に切り詰め（無ければ `null`）
- `number`: `pull_request` / `issue` / `discussion` の `number` または `workflow_run.run_number`（無ければ `null`）
- `title`: 対象オブジェクトのタイトル（`release` は `name` → `tag_name`、`push` は `head_commit.message` の 1 行目 → `ref`、`workflow_run` は `display_title` → `name`、`workflow_job` / `check_run` は `name`）。Unicode コードポイント単位で 120 文字に切り詰め（無ければ `null`）
- `url`: 対象オブジェクトの `html_url` を優先（コメント/レビュー付きイベントおよび `commit_comment` 等のフォールバック経路でも `comment.html_url` / `review.html_url` を優先、`push` は `compare` / `head_commit.url`、最終フォールバックは `repository.html_url`）。Unicode コードポイント単位で 2048 文字に切り詰め（無ければ `null`）
- `sender`: `payload.sender.login`。Unicode コードポイント単位で 100 文字に切り詰め（無ければ `null`）

### `GET /queue?since=<seq>`

- `Authorization: Bearer <QUEUE_TOKEN>` 必須（SHA-256 ハッシュ後に timing-safe 比較）。欠落・形式不正・不一致は `401`。`QUEUE_TOKEN` 未設定時は `500` で fail closed。
- `since` は非負整数（省略時は `0`）。数値でない・負数・小数・空文字・`Number.MAX_SAFE_INTEGER` 超過などは `400`。
- `INITIAL_SEQ` が設定されていて不正な値の場合、および `QUEUE_DO` 未設定時は `500` で fail closed。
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
- DO が空の場合は `200` で `{ "events": [], "latestSeq": <INITIAL_SEQ または 0> }` を返します。
- `latestSeq` は DO が保持する最新 `seq` を返します。

#### ポーリング側の注意

- `latestSeq < since` となった場合は、データ初期化や誤った DO インスタンス切替等による **巻き戻り** の兆候です。
- `events` が空でなく `events[0].seq > since + 1` となった場合は、保持上限 200 件の超過等による **取りこぼし（欠落）** の兆候です。

#### DO ストレージ破損時の挙動

DO ストレージ内のメタデータ・イベント・重複排除・レート制限レコードが破損していた場合、**例外で落とさず `500`（`{ "ok": false, "error": "Queue storage is corrupted" }`）を返します**（`GET /queue`・`POST /webhook` 共通）。空状態として上書きすると `seq` が巻き戻りポーリング側が後続イベントを取りこぼすため、fail closed で既存データを保護する設計としています。

### `GET /health`

認証不要。`200` で `{ "ok": true }` のみを返します（内部状態・設定有無・DO 状態は露出しません）。

## テスト実行方法

Node.js 標準の `node:test` を使用しており、外部依存はありません（Node.js 22 以降推奨）。

```bash
npm test
# または
node --test
```

## ライセンス

[MIT License](./LICENSE)
