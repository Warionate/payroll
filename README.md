# payroll

個人指導塾の講師向け給与計算アプリと、そのステータスページをまとめたリポジトリです。

| ディレクトリ | 中身 |
| --- | --- |
| [`payroll-app/`](./payroll-app) | 給与計算・シフト管理アプリ本体（React + Express + SQLite の npm workspaces）と、前段の Cloudflare Worker |
| [`payroll-status/`](./payroll-status) | ステータスページ・死活監視・Discord 通知・メンテナンスフラグの管理 |

## 全体の構成

```mermaid
flowchart LR
    U[利用者] --> W[Cloudflare Worker<br/>payroll-app/worker]
    W -->|通常時| A[payroll-app]
    W -->|停止・メンテ時| M[メンテ画面 / 503]
    W -. メンテフラグを参照 .-> S[payroll-status]
    S -. 30秒ごとに /healthz を監視 .-> A
    S --> D[Discord 通知]
```

- 利用者のアクセスはすべて Worker を通ります。Worker は payroll-status の `/api/maintenance-status` を見て、停止中やメンテナンス中はアプリへ流さずメンテ画面を返します
- payroll-status はアプリの `/healthz` を監視し、落ちたら自動でメンテ表示に切り替えてステータスページと Discord に投稿します

それぞれの起動方法は各ディレクトリの README を参照してください。

## ドキュメント

- [`payroll-app/ARCHITECTURE.md`](./payroll-app/ARCHITECTURE.md) — 全体構成図（Cloudflare Worker 連携・メンテ切替）とアプリ内部レイヤー
- [`payroll-app/SECURITY.md`](./payroll-app/SECURITY.md) — JWT 二層・Argon2id・WebAuthn パスキー / TOTP / OIDC・AES-256-GCM 等のセキュリティ設計
- [`payroll-app/USAGE.md`](./payroll-app/USAGE.md) — エンドユーザー向け操作ガイド

## ライセンス

[MIT](./LICENSE)。同梱の Noto Sans JP フォントは SIL Open Font License 1.1 です（[THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）。
