# アーキテクチャ

本ドキュメントは、payroll-app の全体構成と内部レイヤーを図で説明するものです。

---

## 1. 全体構成

```mermaid
flowchart TB
    subgraph Users["エンドユーザー"]
        Browser["ブラウザ / PWA"]
        Phone["スマホ<br/>(Web Push 通知)"]
        ExtCal["Google / Apple<br/>カレンダー (iCal)"]
    end

    subgraph CFEdge["Cloudflare Edge"]
        Worker["Worker<br/>payroll-maintenance-shield<br/>payroll.warionate.com/*"]
        TunnelMain["Tunnel<br/>→ payroll-app:4001"]
        TunnelStatus["Tunnel<br/>→ payroll-status:4002"]
    end

    subgraph Main["payroll-app"]
        direction TB
        MainPM2["PM2"]
        subgraph AppStack["Express 5 アプリ"]
            MainApp["Express 5<br/>node cluster<br/>/healthz"]
            MainDB[("SQLite<br/>payroll.db<br/>(Drizzle ORM)")]
            Uploads["uploads/<br/>ファイルストア"]
            AppCron["node-cron<br/>(定期処理)"]
            MainApp --> MainDB
            MainApp --> Uploads
            AppCron --> MainDB
        end
        MainPM2 --> AppStack
    end

    subgraph Sub["payroll-status"]
        direction TB
        SubPM2["PM2"]
        subgraph StatusStack["監視・ステータスページ"]
            StatusApp["Express 5<br/>/api/maintenance-status<br/>/api/status"]
            StatusDB[("SQLite<br/>status.db")]
            DiscordBot["Discord Bot<br/>(discord.js)"]
            HealthCron["ヘルスチェッカー<br/>(setInterval)"]
            StatusApp --> StatusDB
            StatusApp --> DiscordBot
            StatusApp --> HealthCron
        end
        SubPM2 --> StatusStack
    end

    subgraph Ext["外部サービス"]
        Discord["Discord"]
        PushSvc["Web Push<br/>(VAPID)"]
    end

    subgraph Admin["管理系"]
        CFAccess["Cloudflare Access"]
        StatusAdmin["payroll-status /admin<br/>(CF Access 保護)"]
    end

    Browser -- HTTPS --> Worker
    Phone -- HTTPS --> Worker
    ExtCal -- iCal GET --> Worker

    Worker -- pass-through --> TunnelMain
    Worker -. polls<br/>maintenance flag .-> TunnelStatus
    TunnelMain --> MainApp
    TunnelStatus --> StatusApp

    HealthCron -. GET /healthz<br/>30s 間隔 .-> MainApp

    MainApp -. Push 配信 .-> PushSvc
    PushSvc -. 配信 .-> Phone

    DiscordBot <-- Slash<br/>Commands --> Discord
    StatusApp -. Webhook通知 .-> Discord

    CFAccess --> StatusAdmin
    StatusAdmin --> StatusApp
```

### 登場人物

| コンポーネント        | 役割                                                                              | 所在                  |
| --------------------- | --------------------------------------------------------------------------------- | --------------------- |
| **payroll-app**       | 給与計算アプリ本体（`payroll-app/`）                                              | アプリサーバー / PM2  |
| **payroll-status**    | ステータスページ・ヘルスチェック・Discord Bot（同リポジトリ内 `payroll-status/`） | 監視サーバー / PM2    |
| **Cloudflare Worker** | `payroll.warionate.com/*` の前段。メンテ時に HTML/JSON 503 を返してユーザーを保護 | Cloudflare Edge       |
| **Cloudflare Tunnel** | オリジン公開。payroll-app と payroll-status をそれぞれドメインに紐付け            | オリジン ↔ Cloudflare |
| **Cloudflare Access** | 管理画面へのアクセス制御                                                          | Cloudflare Edge       |
| **Discord**           | Bot 経由の投稿・メンテ切替。Webhook で障害/復旧を通知                             | 外部                  |

### メンテナンスフロー

1. `payroll-status` の DB フラグ (`maintenance_mode=true`) または `/healthz` の 3 連続失敗で「メンテ中」判定
2. Cloudflare Worker が 10 秒キャッシュでそのフラグをポーリング
3. フラグが立っている間、Worker は
   - ナビゲーションには **メンテ HTML (503)**
   - `/api/*` には **`X-Maintenance: 1` 付きの JSON 503**
     を返す
4. クライアント側 `MaintenancePage` が 15 秒間隔で `/api/auth/me` を叩き、ヘッダーが外れたら自動リロード

詳細は [worker/README.md](./worker/README.md) と [payroll-status/README.md](../payroll-status/README.md) を参照。

---

## 2. アプリ内部レイヤー

```mermaid
flowchart TB
    subgraph Client["Client (React 19 + Vite)"]
        direction TB
        Pages["pages/<br/>(画面)"]
        Components["components/<br/>(UI)"]
        Contexts["contexts/<br/>(AuthContext 等)"]
        Hooks["hooks/<br/>(TanStack Query 等)"]
        APIClient["api/<br/>Axios + interceptor"]
        SW["sw.ts<br/>Service Worker<br/>(VitePWA injectManifest)"]

        Pages --> Components
        Pages --> Contexts
        Pages --> Hooks
        Hooks --> APIClient
        Contexts --> APIClient
    end

    subgraph Shared["packages/shared (@payroll/shared)"]
        direction LR
        SharedTypes["types/"]
        SharedSchemas["schemas/<br/>(Zod)"]
        SharedUtils["utils/<br/>(salaryCalc)"]
        SharedConst["constants/"]
    end

    subgraph Server["Server (Express 5)"]
        direction TB
        Routes["routes/<br/>(URL マッピング)"]
        MW["middleware/<br/>auth / validate /<br/>requestId / uploadAccess"]
        Controllers["controllers/<br/>(HTTP 入出力)"]
        Services["services/<br/>(ビジネスロジック)"]
        Repos["repositories/<br/>(Drizzle ORM)"]
        SchedulerMod["scheduler.ts<br/>(node-cron:<br/>定期処理)"]
        DB[("SQLite<br/>payroll.db")]
        FS["uploads/"]

        Routes --> MW --> Controllers --> Services --> Repos --> DB
        Services --> FS
        SchedulerMod --> Services
    end

    Client -- HTTPS (JWT Cookie) --> Routes
    Client --- Shared
    Server --- Shared
```

### 層の責務

| 層                  | 責務                                                                           |
| ------------------- | ------------------------------------------------------------------------------ |
| **routes/**         | URL → controller のマッピング。パスパラメータの Zod バリデーションをここで適用 |
| **middleware/**     | JWT 検証、Zod ボディバリデーション、Request ID 付与、アップロードアクセス制御  |
| **controllers/**    | HTTP の入出力のみ。ビジネスロジックは持たない                                  |
| **services/**       | ビジネスロジック。複数リポジトリにまたがるトランザクションや暗号化の境界       |
| **repositories/**   | Drizzle ORM で DB アクセス。SQL はここに閉じる                                 |
| **@payroll/shared** | サーバー/クライアントで共有する型・Zod スキーマ・給与計算関数・定数            |

### 認証と更新配信

- **JWT 二層**: アクセストークン(15 分) + リフレッシュトークン(30 日)。どちらも `HttpOnly` Cookie
- **二段階認証・パスワードレス**: パスキー（WebAuthn）/ TOTP / OIDC 連携に対応し、パスキー（または OIDC）登録済みならパスワードを外した運用も可能（詳細は [SECURITY.md](./SECURITY.md)）
- **更新配信**: WebSocket は廃止済み。お知らせ等の即時性は TanStack Query のポーリング + Web Push でまかなう
- **Web Push**: VAPID でサブスクリプションを保存し、通知送信は `utils/push.ts` 経由

### バックアップ

`scheduler.ts` の定期処理および `server/tools/backup.cjs` で、`better-sqlite3` のオンラインバックアップ API を使い SQLite DB のスナップショットを安全に取得する設計です（`umask 077` により本人以外読み取り不可で保存）。

---

&copy; 2025-2026 Warionate.
