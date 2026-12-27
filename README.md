# GOOSE PARADE

UEDWORKS · Public Beta · `uedworks.goose-parade`

デスクトップ版 VS Code で、ローカルの Parquet と CSV を表として開けます。列の型や欠損値を調べ、読み取り専用の SQL で集計し、セルを編集した結果を別のファイルに保存できます。

## インストールと更新

**v0.14.1 は macOS（Apple Silicon）と Windows 11（x64）に対応しています。** デスクトップ版 VS Code 1.150.0 以降の 1.x が必要です。

[VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=uedworks.goose-parade) から導入できます。更新前に編集中のファイルを保存してください。オフライン環境に持ち込む場合やファイルを照合する場合は、以下の手順で VSIX を使います。

1. [UEDWORKS の GitHub Releases](https://github.com/uedworks/goose-parade/releases) で、対象の版と配布停止の告知がないことを確認し、環境に合うファイルを取得します。
   - macOS（Apple Silicon）用 `goose-parade-0.14.1-darwin-arm64.vsix`
   - Windows 11（x64）用 `goose-parade-0.14.1-win32-x64.vsix`
2. ダウンロード先でリリース本文にある OS 別のコマンドを実行し、表示された SHA-256 と本文の値を照合します。値が異なる場合はインストールを中止してください。
3. VS Code で「拡張機能」→「…」→「VSIX からのインストール」を選び、取得したファイルを指定します。
4. 拡張機能で `@id:uedworks.goose-parade` を検索し、バージョンを確認します。

VSIX で手動更新するときも、新しい版のファイル名と SHA-256 で同じ手順を繰り返します。拡張自体は更新確認の通信を行いません。

**表示言語の変更**　v0.13.0 から初期設定が「自動」になりました。これまで未設定の場合、VS Code が日本語なら日本語、それ以外なら英語で開きます。日本語で使い続けるには、設定の `goose-parade.language` で「日本語」を選びます。選択済みの「日本語」「English」は維持されます。設定の変更は新しいタブから反映されます。

## 最初の操作

[画像付きの操作ガイド](https://github.com/uedworks/goose-parade/blob/main/apps/vscode/README.md)では、4 件の注文を都市別に集計する例を CSV と SQL 付きで紹介しています。

**信頼できる提供元のファイルだけを開き、重要なデータは事前にバックアップしてください。**

- VS Code を起動し、エクスプローラーで Parquet をクリックします。CSV は右クリックし、「ファイルを開くアプリケーションの選択…（Open With…）」から GOOSE PARADE を選びます。
- Windows で新しいプロファイルの初回起動時に Parquet を指定すると、バイナリ警告が出ることがあります。警告のタブを右クリックし、「エディターを再度開く…（Reopen Editor With…）」から GOOSE PARADE を選びます。既定の変更や再起動は不要です。起動後は Ctrl+O で別のファイルを開けます。
- Data で値を、Schema で型を確認します。Compare で NULL 制約を比べるときは、相手を追加して「スキーマ比較」→「比較する」を選びます。
- 編集は一度に 200 セルまでです。タブを閉じると未保存の変更は失われます。保存にはハードリンク対応のローカルフォルダーを選んでください。

### Parquet の列表示と検索（v0.14.1）

- Data でセルか列見出しを選び、「折り返し」と「1行で省略」を列ごとに切り替えます。既定は折り返しです。「表全体に適用」で全列を揃えられます。
- 見出しの右端をドラッグすると列幅を変更できます。ダブルクリックで自動幅に戻ります。数値で指定するには、列メニューのフィルターの下にある「列幅の設定」を開きます。閉じた状態でも現在の幅を確認できます。
- 「セル詳細」で選択した値の改行を確認できます。プレビューの上限は 1 セル 4,000 UTF-16 コード単位です。取得時に省略された値には注意が表示され、詳細からの全文コピーはできません。
- 列メニューで複数の値を 1 行ずつ入力します。「いずれかに等しい」「いずれかを含む」は最大 100 件、「すべてを含む」は最大 10 件です。空行と重複は除きます。
- 「正規表現に一致」は RE2 の部分一致です。例として `^ORD-[0-9]+$` は ORD- に数字が続く値に一致します。先頭に `(?i)` を付けると大文字と小文字を区別しません。検索は表示上省略された部分も対象です。

### 保存と出力の範囲

| 操作 | 出力される範囲 |
| --- | --- |
| 編集後の別名保存・形式変換 | 絞り込み・並べ替えにかかわらず全行を原本の順に出力 |
| SQL 結果の表示・コピー・CSV 保存 | 結果の先頭 100 行まで |

原本は変更しません。Parquet の独自メタデータは引き継がず、未編集列でも型の注釈や日時の単位が変わることがあります。保存先を開き直して型と値を確認してください。

## 問題の報告

- **脆弱性の疑い**があれば [SECURITY.md](SECURITY.md) の非公開報告手順に従ってください。
- [不具合・機能要望・使用事例](https://github.com/uedworks/goose-parade/issues/new/choose) は公開されます。架空のデータを使い、実データ、個人情報、ファイル名やパス、認証情報、業務で使った SQL は画像やログにも含めないでください。

このリポジトリにはリリースごとのソースを掲載します。現在は外部からのプルリクエストや個別サポートに対応していません。修正時期や継続的な更新はお約束できません。

## 設計

VS Code で拡張機能の詳細を開くと、VS Code が GitHub（`raw.githubusercontent.com`）からその版の表紙とデモ GIF を取得します。画像の読み込みに、開いたデータやそのパスは使いません。オフラインでも本文と操作例を読めます。

`apps/vscode` に拡張本体とテストがあります。`extension.cjs` が VS Code のファイル選択と保存先を管理し、`media/` の Webview が表と操作画面を表示します。`reader.cjs` は選択済みのデータを DuckDB で読みます。`sql-policy.cjs` が構文木を検査し、許可した読み取り操作だけを実行します。

データは端末内で処理します。拡張自体は外部通信やテレメトリ送信を行わず、実行時に依存ライブラリを自動取得しません。VS Code 本体の更新確認、Marketplace への照会、テレメトリは[利用者または管理者が設定](https://code.visualstudio.com/docs/configure/telemetry)します。任意の Codex 連携は初期設定でオフです。依頼を添付した場合の外部送信は Codex 側の設定に従います。

## ビルドとテスト

Node.js 24 系、pnpm 11.25.0、Git、Python 3.13、uv を使用します。次のコマンドはソースのルートから実行してください。初回の依存取得にはネットワーク接続が必要です。

### 合成データを作る

テスト用の Parquet 6 ファイルを `.local/phase-0/parquet/` に生成します。このディレクトリには実データを置かないでください。

```sh
uv run --locked --no-python-downloads --script apps/vscode/fixtures/generate.py
uv run --locked --no-python-downloads --script apps/vscode/fixtures/generate.py --load
uv run --locked --no-python-downloads --script apps/vscode/fixtures/generate.py --cancel-probe
uv run --locked --no-python-downloads --script apps/vscode/fixtures/generate.py --inspection
```

### macOS arm64 で検証する

```sh
pnpm --dir apps/vscode install --frozen-lockfile --ignore-scripts
pnpm --dir apps/vscode test
node apps/vscode/package-vsix.mjs darwin-arm64
node apps/vscode/audit-vsix.mjs darwin-arm64
```

VSIX と SHA-256 は `.local/phase-3/vsix/` に出力します。パッケージ作成時に収録物を検査します。最後のコマンドで同じ検査を再実行できます。

VS Code と `code` CLI、`unzip` が使える macOS では、次の追加検査ができます。通信試験には `sandbox-exec` を使います。画面の試験では外部 IP への接続を遮断し、一時プロファイルの VS Code を Electron の `--no-sandbox` 付きで起動します。

```sh
node apps/vscode/check-network.mjs
node apps/vscode/check-vsix.mjs
```

### 開発者向けの追加検証（Windows x64）

Windows の一時領域には固定 NTFS と Windows PowerShell 5.1、保存先にはハードリンク対応が必要です。Windows 実機では依存を導入して合成データを生成した後、`node --test apps/vscode/test/windows-input.test.cjs apps/vscode/test/save-safety.test.cjs apps/vscode/test/windows-storage.test.cjs` で保存と権限を検査できます。ACL の変更は合成データ用に作った試験フォルダー内に限ります。試験用の親フォルダーの権限で処理が止まる場合は、試験プロセスの TEMP と TMP だけを本人専用のテスト用フォルダーに変更してください。

macOS で Windows 版も作る場合は別の作業用コピーで次を実行してください。以下のコマンドは VSIX の作成と内容検査までを行います。生成した VSIX の動作は Windows x64 の実機で別途確認してください。

```sh
pnpm --dir apps/vscode install --os win32 --cpu x64 --frozen-lockfile --ignore-scripts
node apps/vscode/package-vsix.mjs win32-x64
node apps/vscode/audit-vsix.mjs win32-x64
```

## ライセンス

自作コード、テスト、ビルドスクリプト、アヒルのアイコン、GOOSE PARADE の文字ロゴ（`apps/vscode/media/goose-parade.svg`）には MIT License を適用します。文字ロゴは Chakra Petch Light で作成した SVG です。フォント本体は同梱していません。ルートの `LICENSE` と `apps/vscode/LICENSE.txt` は同じ内容です。第三者のソフトウェアはそれぞれの条件に従います。

`apps/vscode/NATIVE_NOTICES.txt` はネイティブバイナリの追加通知です。`apps/vscode/native-notices.json` に記録した版と SHA-256 をビルド時に照合します。VSIX の `extension/THIRD_PARTY_NOTICES.txt` から各ライセンスと追加通知を確認できます。
