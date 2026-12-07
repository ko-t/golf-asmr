# デプロイ・運用手順（GitHub Pages）

本ドキュメントは、Golf ASMR ショットトラック生成アプリ（100% クライアント完結 SPA）の GitHub Pages 公開設定、CI/CD 品質ゲート、通常リリース、およびロールバック手順を定義します。

- **公開 URL**: `https://ko-t.github.io/golf-asmr/`
- **ベースパス**: `/golf-asmr/`（環境変数 `VITE_BASE_PATH` で変更可能）
- **ホスティング構成**: GitHub Pages（GitHub Actions OIDC デプロイ、長寿命シークレット 0 件、運用コスト 0 円）
- **静的配信制約**: `SharedArrayBuffer` / `Atomics` / COOP・COEP ヘッダー非依存、本番 `<meta http-equiv="Content-Security-Policy">` により外部通信 0 バイト（`connect-src 'none'`）を強制

---

## 1. 初回 1 回のリポジトリ設定チェックリスト

GitHub Actions からの OIDC デプロイおよび緊急ロールバックタグを有効化するため、リポジトリ管理者は初回のみ以下を設定してください。

1. **Pages ソース設定**
   - `Settings > Pages > Build and deployment > Source` を **`GitHub Actions`** に設定する。
2. **HTTPS 強制の確認**
   - `Settings > Pages > Enforce HTTPS` が有効であることを確認する。
3. **Environment 保護ルール（`github-pages`）**
   - `Settings > Environments > github-pages > Deployment branches and tags` を **Selected branches and tags** に設定し、以下の 3 ルールを許可する：
     - Branch: `main`
     - Tag: `rollback-*`
     - Tag: `v*`

> **セキュリティ注意**: PAT・SSH 鍵・API キーなどのリポジトリシークレットは一切登録しないでください（`.github/workflows/ci-deploy.yml` は GitHub OIDC 短命トークンのみを使用します）。

---

## 2. ローカル品質ゲート・ビルド検証手順

PR 作成前またはリリース前に、CI と同じ品質ゲートをローカルで実行できます。

```bash
npm ci
npm run format:check
npm run lint
npm run typecheck
npm run check:invariants
npm run test:coverage
VITE_BASE_PATH=/golf-asmr/ npm run build
VITE_BASE_PATH=/golf-asmr/ npm run verify:dist
npm run test:e2e
```

### `npm run verify:dist` の検証内容
`scripts/verify-dist-artifact.mjs` は、本番ビルド成果物 `dist/` に対して以下を独立検証します：
- `dist/index.html` の存在および非空
- `dist/.nojekyll` の存在（`public/.nojekyll` からの同梱確認）
- `<meta http-equiv="Content-Security-Policy">` の HTML エンティティデコード後、必須 8 ディレクティブ（`default-src 'self'`, `connect-src 'none'`, `script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`, `media-src 'self' blob:`, `object-src 'none'`, `base-uri 'self'`）がすべて一致すること
- `<script src>` / `<link href>` がすべて期待ベースパス（既定 `/golf-asmr/`）起点であり、ルート絶対パス（`/assets/...`）や外部 URL（`http://`, `https://`, `//`）を含まないこと
- `dist/assets/*.js` に `SharedArrayBuffer` / `Atomics` が含まれないこと

---

## 3. 通常リリース手順（`ci` → `deploy` → `smoke`）

1. 作業ブランチから `main` 向けに Pull Request を作成する。
   - `.github/workflows/ci-deploy.yml` の `ci` ジョブが自動実行される（`pull_request` では `deploy` / `smoke` は実行されない）。
2. 全 9 品質・ビルド・E2E ゲート（ラインカバレッジ 80% 以上を含む）の合格を確認し、`main` へ squash-merge する。
3. `main` への `push` を契機に、`ci` → `deploy` → `smoke` の 3 ジョブが直列実行される。
   - `deploy` は `ci` で検証済みの `dist/` アーティファクト（`include-hidden-files: true`）をそのまま復元し、再ビルドを行わず `.nojekyll` / `index.html` を二重検証したうえで GitHub Pages へアトミック公開する。
   - `smoke` は公開 URL に対して最大 5 回・10 秒間隔で `curl` 検証を行い、HTTP 200・CSP メタタグ（`connect-src 'none'`）・`/golf-asmr/assets/` 配信を確認する。

---

## 4. ロールバック手順

### 4.1 標準ロールバック（推奨）
1. 障害原因のコミットに対して `git revert <commit-sha>` を実行し、`main` へプッシュする。
2. 通常の `ci` → `deploy` → `smoke` パイプラインが自動実行され、検証済みの安定状態へ復旧する。

### 4.2 緊急ロールバック（タグ指定 `workflow_dispatch`）
1. 既知の安定版コミットに付与したタグ（例: `rollback-20261207` または `v0.1.0`）を確認する。
2. GitHub Actions の **CI and Deploy to GitHub Pages** ワークフロー画面で **Run workflow** を開き、`Use workflow from` で対象タグを選択して実行する。
3. `ci` 全ゲート通過後に `deploy` → `smoke` が実行され、公開サイトが当該タグのビルド成果物へ切り替わる（目標復旧時間 10 分以内）。

---

## 5. 監視・異常検知ポリシー

- プライバシー原則（外部通信 0 バイト）およびゼロコスト要件に基づき、クライアントテレメトリ・外部 SaaS・定期 cron 監視は導入しない。
- `ci` / `deploy` / `smoke` のいずれかが失敗した場合、GitHub Actions 標準通知によりリポジトリオーナーへ通知される。
- `smoke` ジョブが 5 回すべて失敗した場合は、即時ロールバック判断トリガーとして上記 §4 の手順で復旧する。
