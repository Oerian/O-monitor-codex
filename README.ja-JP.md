<div align="center">

<img src="assets/logo.svg" alt="O-monitor for Codex Logo" width="84" />

# O-monitor for Codex

**OpenAI Codex Desktop・VS Code 拡張・Codex CLI 向けのリアルタイム使用量・生成速度・TTFT・10 チャンネルコンテキスト内訳・5時間/週間クォータ・コスト分析・暗号化マルチアカウント管理モニター。**

*外部 npm 依存ゼロ · アプリ内ネイティブ CDP カプセル＆4 タブポップオーバー · 9 言語対応*

<p>
  <a href="https://github.com/Oerian/O-monitor-codex/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPLv3" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.15%2B-339933.svg" alt="Node.js 22.15+" />
  <img src="https://img.shields.io/badge/Dependencies-0%20external%20npm-brightgreen.svg" alt="Zero Dependencies" />
  <img src="https://img.shields.io/badge/Languages-9%20locales-6366f1.svg" alt="9 UI Languages" />
</p>

<p>
  <a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <strong>日本語</strong>
</p>

</div>

---

## プレビュー（Codex Desktop アプリ内ネイティブ配置）

`app.asar` を一切改変せず、外部の黒いフローティングウィンドウもブラウザも開かず、ローカル CDP 経由で **Codex Desktop のタイトルバーまたは入力欄ツールバーへ直接カプセルを埋め込みます**。ホバーでクイックプレビュー、クリックでアプリ内に 4 タブパネルをその場展開できます。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/codex-inapp-capsule.png" alt="Codex Desktop タイトルバーカプセル" /><br/>
      <sub><strong>アプリ内タイトルバーカプセル</strong>（実行状態・TPS・TTFT・コンテキストリング）</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/codex-inapp-popover.png" alt="Codex Desktop 4 タブパネル" /><br/>
      <sub><strong>アプリ内 4 タブパネル</strong>（ライブ監視 / 使用統計 / ステップ明細 / 設定）</sub>
    </td>
  </tr>
</table>

---

## 主な機能

- **リアルタイムテレメトリ & 自由配置**: 生成速度（ローカルツール実行待ち時間を除外した正確な `tok/s`）、ネイティブ `TTFT`、セッション平均速度、ステップ／累計コスト、プロンプトキャッシュ命中率と節約額、10 チャンネルのコンテキスト構成をリアルタイム表示。
- **5 時間 / 週間クォータプール**: Codex ローカルログの `rate_limits` を直接読み取り、残量・リセットカウントダウン・サイクル集計・週間フル容量の自動キャリブレーションを表示。
- **`.jsonl` & `.jsonl.zst` ネイティブ解析**: Node.js 標準の `node:zlib`（zstd）とディスク解析キャッシュにより、圧縮アーカイブ済みセッションも高速かつ正確に解析し、キャッシュ入力の二重課金を防止。
- **使用量分析 & ネイティブエクスポート**: 9 つの期間プリセット、トレンド折れ線／カレンダーヒートマップ（90 日超）、モデル・ワークスペース・セッションランキング、外部依存ゼロの `.xlsx` 出力および Markdown 要約コピーに対応。
- **AES-256-GCM 暗号化マルチアカウント管理**: 現在の `~/.codex/auth.json` 保存、一括インポート（`auth.json` / JWT / Refresh Token / API Key）、別名・グループ・ピン留め・最適切替レコメンド、二次パスワード保護、ワンクリック切替＆MSIX デバッグ起動による自動再接続をサポート。
- **9 言語フルローカライズ**: `en-US`、`zh-CN`、`zh-TW`、`ja-JP`、`ko-KR`、`de-DE`、`fr-FR`、`ru-RU`、`vi-VN` の全 1,350 項目を Codex 向けにネイティブ翻訳済み。

---

## クイックスタート

Node.js 24 を推奨します。[Zstd の標準サポート](https://nodejs.org/api/zlib.html#zlibzstddecompresssyncbuffer-options)には 22.x では 22.15 以上、23.x では 23.8 以上が必要です。

**HTTP 接続**　すべての `/api/` リクエストにトークンが必要です。既定のローカル画面とアプリ内カプセルは自動で処理します。外部クライアントでは `O_MONITOR_CODEX_TOKEN` を設定し、`Authorization: Bearer <token>` を送信します。固定トークンを設定すると、単独の Web 画面を開くたびに入力が必要です。HTTP サービスはループバックでの使用を推奨します。

**集計**　費用は API 料金から換算した推定額です。SQLite に総量しかない場合はセッション一覧に総量を残し、内訳と費用は推定しません。期限切れのクォータは次の更新まで不明として扱います。

必要環境: **Node.js 22.15+**（`npm install` 不要）

```powershell
# 1. Windows でアプリ内カプセル付き Codex Desktop を起動
.\launch-codex-with-monitor.ps1

# 2. バックグラウンド CDP ブリッジデーモン単体起動（既定ポート 8788）
node sidecars/panel/standalone.mjs --port 8788

# 3. Codex CLI 24-bit ANSI ステータスライン出力
node sidecars/panel/cli-statusline.mjs --style pill --preset full
```

---

## クレジット・ライセンス

本プロジェクトは OpenAI とは無関係の独立した非公式オープンソースプロジェクトであり、以下のプロジェクトから派生しています：
- [`Oerian/O-monitor`](https://github.com/Oerian/O-monitor)
- [`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor)

ライセンスは **GNU General Public License v3.0 (GPLv3)** です。詳細は [LICENSE](LICENSE) および [NOTICE](NOTICE) をご覧ください。
