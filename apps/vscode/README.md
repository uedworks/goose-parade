![GOOSE PARADE — Parquet, like a spreadsheet.](readme/cover.png)

<br>

# Parquetを、スプレッドシート感覚で。

**GOOSE PARADE** は、Parquet と CSV を表で開く VS Code 拡張です。

絞り込みも SQL 集計もオフラインで。編集結果は、原本を残して新しいファイルに保存できます。

`PUBLIC BETA`　macOS（Apple Silicon）・Windows 11（x64）<br>
デスクトップ版 VS Code 1.150.0 以降の 1.x

<br>

<details>
<summary>English · Quick start</summary>

Use desktop VS Code 1.150.0 or later (1.x) on macOS (Apple Silicon) or Windows 11 (x64).

Set `goose-parade.language` to **English** in VS Code Settings and reopen the file. Open a trusted Parquet file in Explorer. For CSV, right-click → **Open With… → GOOSE PARADE**. Back up important files first.

- **Data** filters the whole file. **SQL** runs read-only queries on `data` independently of those filters. Results, copies and CSV exports are limited to the first **100 result rows**.
- **Edit cells** → double-click → Enter → **Save as**. Save before closing the tab. Edits (up to 200 cells) and conversions write **all rows in original order** to a new file. Check the copy for changes to types, metadata or formula-like CSV values.
- Processing is local. Temporary files are unencrypted. Check clipboard and folder sync. Codex integration is off by default. Review the request, attachment path and Codex settings before sending. VS Code fetches this page’s images from GitHub.

[How to Use](https://uedworks.com/goose-parade/guide?lang=en) · [FAQ](https://uedworks.com/goose-parade/faq?lang=en)

</details>

<br>

## 01 ｜ 表を開く

VS Code のエクスプローラーで、信頼できるファイルを選びます。重要なデータは事前にバックアップしてください。

| ファイル | 開き方 |
| --- | --- |
| Parquet | ファイルをクリック |
| CSV | 右クリック → **別のエディターで開く…** → **GOOSE PARADE** |

**Data** では 100 行ずつ表示します。列名の横のボタンで、ファイル全体を絞り込めます。

- **Parquet が表で開かないとき**は、CSV と同じ手順で開いてください。
- **CSV が文字化けするとき**は「文字コード」で **Shift_JIS (CP932)** を試してください。

<br>

## 02 ｜ SQL で集計する

**SQL** タブで `SELECT * FROM data` と入力し、**実行** を押します。

`data` は今開いている表です。SQL は読み取り専用で、Data の絞り込みは反映されません。

![4 件の注文を都市別に集計する操作例](readme/orders.gif)

<details>
<summary>サンプルで試す ｜ 都市別の売上集計</summary>

次の 4 件を `orders.csv` として保存し、GOOSE PARADE で開きます。「全列を文字列で読む」はオンのままにします。注文番号の `001` がそのまま残ります。

```csv
order_id,city,amount
001,Tokyo,8400
002,Kyoto,15200
003,Tokyo,11200
004,Fukuoka,11200
```

一番高い注文は Kyoto の 15,200 円です。**SQL** の入力欄を次の内容に置き換え、金額だけを整数に変えて合計してみましょう。

```sql
SELECT city,
  SUM(CAST(amount AS INT)) AS total
FROM data
GROUP BY city
ORDER BY total DESC
```

**1 位は Tokyo の 19,600 円。** 2 件の合計で Kyoto を上回ります。

</details>

<br>

## 03 ｜ 原本を残して保存する

**Data → セル編集** でセルをダブルクリックし、Enter で確定します。一度に編集できるのは 200 セルまでです。

**タブを閉じると未保存の変更は失われます。** 「別名で保存」で新しいファイルを作り、保存したコピーを開いて確認してください。

| 操作 | 対象 |
| --- | --- |
| 別名保存・形式変換 | 絞り込みや並べ替えにかかわらず、原本の順で **全行** |
| SQL 結果の表示・コピー・CSV 保存 | 実行結果の **先頭 100 行まで** |

- **Parquet** の別名保存では独自メタデータが失われ、未編集の列でも型の注釈や日時の単位が変わることがあります。
- **CSV** の編集には「全列を文字列で読む」を使います。表のコピーや CSV 保存では、Excel 数式対策で列名や値の先頭に `'` が付くことがあります。

<br>

## データとプライバシー

GOOSE PARADE は端末内で処理し、外部通信や利用状況の送信を行いません。VS Code はこの画面の画像を GitHub から読み込みます。画像の URL に開いたファイルの名前や表の内容は含まれません。

**Codex 連携は初期設定でオフです。** 「Codex に添付」で、目的・選んだ列名と型を含む依頼ファイルとそのパスが Codex 拡張に渡ります。原本や行データは自動添付されません。チャットを送る前に、添付内容と Codex 側の設定を確認してください。

一時ファイルは暗号化されません。保存先の共有範囲とクリップボードの同期設定も確認してください。

<details>
<summary>一時ファイルと保存先</summary>

保存先にはハードリンク対応のローカルフォルダーを選びます。Windows では操作ごとに入力全体を一時コピーするため、固定 NTFS ドライブに十分な空きが必要です。

強制終了や削除失敗で一時ファイルが残った場合は、VS Code をすべて閉じてから、Windows は `%LOCALAPPDATA%`、macOS はシステムの一時領域を確認します。別のボリュームに保存した場合は保存先も確認してください。

`goose-parade-input-`、`goose-parade-edit-`、`goose-parade-save-` で始まるフォルダーのうち、自分の操作で作成し、使用中でないと確認できたものだけを削除してください。

</details>

---

[使い方](https://uedworks.com/goose-parade/guide) · [FAQ](https://uedworks.com/goose-parade/faq) · [手動更新](https://github.com/uedworks/goose-parade/releases) · [不具合・要望](https://github.com/uedworks/goose-parade/issues/new/choose) · [脆弱性の非公開報告](https://github.com/uedworks/goose-parade/security)

公開の Issue には架空のデータを使い、実データ・業務の SQL・パス・認証情報を含めないでください。脆弱性は **Report a vulnerability** から非公開で報告してください。

**MIT License** · 自作コード、README の図版、アヒルのアイコン、GOOSE PARADE の文字ロゴが対象です。VSIX の `extension/` に `LICENSE.txt`、`THIRD_PARTY_NOTICES.txt`、`NATIVE_NOTICES.txt` を収録しています。
