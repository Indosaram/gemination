# Gemination — プロジェクト概要

[English](../../README.en.md) | **日本語** | [한국어](../../README.md) | [简体中文](../../README.zh-CN.md) | [繁體中文](../../README.zh-TW.md)

このページは概要であり、全文の翻訳ではありません。詳しいコマンドと現在の動作は、リンク先の主要ドキュメントを参照してください。

Gemination は、Gemini Web やローカル MCP クライアントから、許可された PC の作業フォルダーを扱うための MCP サーバーです。Studio UI と OpenAI 互換のモデルゲートウェイも含みます。

## 主な内容

- macOS・Windows・Linux 向けのファイル、検索、Git、コマンド、プロセス操作用 MCP ツール。
- OAuth と Streamable HTTP の接続に加え、ローカルクライアント用 stdio 接続を提供。
- Studio UI、ワークスペース制限、機密情報のマスキング、監査ログ、Gemini のモデルゲートウェイ。
- 最大 32 アカウントのモデル API プールと、Chromium ごとの HTTP・HTTPS・認証なし SOCKS5 プロキシ固定。結果不明の要求は別アカウントで自動再生成しません。[設定・運用ガイド](../provider-pool.md)と[設定例](../provider-pool.example.json)を参照してください。

## はじめに

まず [英語 README](../../README.en.md) の環境要件と接続方式を確認してください。Bun 1.4 以降が必要です。リポジトリのルートで `bun install --frozen-lockfile` を実行し、Studio を使う場合は `bun run gui` で開始します。接続先の認証と作業フォルダーの設定が必要です。

## 対応範囲と制限

- Gemini Web のコネクター利用可否はアカウントや提供状況に依存します。ローカル stdio 接続と Web コネクターは別の接続方式です。
- コマンドのガードレールは OS のコンテナーサンドボックスではありません。モデルゲートウェイにも README に記載された再試行・クォータ・ブラウザー検証の制約があります。
- このページは日本語の紹介です。Studio UI が日本語に対応したことを意味しません。既存の UI 言語はメイン README を参照してください。

## よくある質問

### ローカル MCP 接続に外部トンネルは必要ですか？

stdio 接続はローカル MCP クライアント用で、外部 HTTPS トンネルを必要としません。Web 側の接続には選んだ方式の設定が必要です。

### MCP サーバーとモデルゲートウェイは同じですか？

別の役割です。MCP はローカル操作ツールを公開し、ゲートウェイは `/v1/models` と `/v1/chat/completions` を通じて対応クライアントへモデルを提供します。

## 関連ドキュメント

- [한국어 README](../../README.md)
- [English README](../../README.en.md)
- [简体中文 README](../../README.zh-CN.md)
- [Architecture](../../docs/architecture.md)
- [Studio design](../../docs/design.md)
- [License](../../LICENSE)
