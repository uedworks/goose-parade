![GOOSE PARADE — Parquet, like a spreadsheet.](readme/cover.png)

# Open Parquet and CSV in VS Code

Filter and sort without writing SQL. Run a local query, or edit a cell and save a new file. **Your original stays untouched.**

[How to Use](https://uedworks.com/goose-parade/guide?lang=en) · [FAQ](https://uedworks.com/goose-parade/faq?lang=en) · [日本語ガイド](https://uedworks.com/goose-parade/guide)

`PUBLIC BETA` · macOS (Apple Silicon) and Windows 11 x64 · Desktop VS Code 1.150.0 or later (1.x)

![In orders.parquet, filter city to Tokyo and sort amount from highest to lowest. Four of nine orders match.](readme/filter-sort.gif)

**Which Tokyo order was the largest?** In **Data**, use the menu beside `city` to filter for Tokyo. Open the menu beside `amount` and choose **Descending**. Order 006 comes first at 18,600.

## Open your first file

Back up important data and open only files you trust.

- **Parquet** — Click the file in the VS Code Explorer.
- **CSV** — Right-click the file and choose **Open With… → GOOSE PARADE**. For Japanese text that looks garbled, try **Shift_JIS (CP932)**.
- **Binary warning on first launch?** On Windows, this can happen when you start VS Code with a Parquet file in a new profile. Right-click the warning tab and choose **Reopen Editor With… → GOOSE PARADE**. No restart or change of default editor is needed. Use **Ctrl+O** to open another file once VS Code is running.

**Language** follows VS Code by default. Choose **日本語** or **English** in `goose-parade.language` to override it for new tabs.

## Explore the whole file

**Data** shows 100 rows per page. Filters and sorting apply across the file. Check column types in **Schema**, look for missing or duplicate values in **Profile**, or use **Compare** to see what changed between two files.

### Read and filter Parquet columns

- Select a cell or column header and choose **Single line** to scan IDs or **Wrap text** to compare long values. Wrapping is the default. Use **Apply to entire table** to change all columns.
- Drag the right edge of a column header to resize it. Double-click the edge to restore automatic width. To enter a precise width, expand **Column width** below the filter in the column menu.
- Open **Cell details** to read the selected value with its line breaks. The preview holds up to 4,000 UTF-16 code units per cell. If a value was truncated on load, the panel shows a warning and disables copying the full value.
- In a column filter, paste one value per line. **Equals any of** and **Contains any of** accept up to 100 distinct values. **Contains all of** accepts up to 10.
- Choose **Matches regular expression** to find patterns such as `^ORD-[0-9]+$`. Matching uses RE2 and is case-sensitive by default. Prefix the pattern with `(?i)` to ignore case.

These controls are available in the Parquet **Data** tab. Filters search the source values even when the preview is shortened.

### Query with SQL

Open **SQL** and choose **Run** to query the current table, `data`. Queries are read-only and run locally. Filters in **Data** do not apply to SQL.

![Group four CSV orders by city. Tokyo leads with a total of 19,600.](readme/orders.gif)

<details>
<summary>Try it with four orders · CSV and SQL included</summary>

Save these rows as `orders.csv`. Open the file in GOOSE PARADE with **All columns as text** enabled to keep the leading zeros in the order IDs.

```csv
order_id,city,amount
001,Tokyo,8400
002,Kyoto,15200
003,Tokyo,11200
004,Fukuoka,11200
```

Kyoto has the largest single order. Which city has the highest total? Replace the query in **SQL** with the following and choose **Run**.

```sql
SELECT city,
  SUM(CAST(amount AS INT)) AS total
FROM data
GROUP BY city
ORDER BY total DESC
```

Tokyo's two orders add up to 19,600.

</details>

## Edit and save a copy

Choose **Data → Edit cells**, double-click a cell, then press Enter. Edit up to **200 cells**. Choose **Save as Parquet** or **Save as CSV** before closing the tab. Closing discards unsaved changes.

| Operation | Rows included |
| --- | --- |
| Save edits or convert a file | **All rows in original order**, regardless of filters or sorting |
| View, copy or export SQL results to CSV | **First 100 result rows** |

Reopen the copy to check it. Saving Parquet drops custom metadata and may change type annotations or timestamp units even in unedited columns. CSV editing requires **All columns as text**. Excel formula protection may add a leading apostrophe to headers or values when copying or exporting to CSV.

## Data and privacy

GOOSE PARADE processes files locally without telemetry or runtime network requests. VS Code loads this page's images from GitHub. Image URLs contain no file names from your workspace or table data.

**Codex integration is off by default.** Attaching a request shares the request file and its path with the Codex extension. It does not automatically attach the original file or its rows. Check the contents and Codex settings before sending.

<details>
<summary>Temporary files and storage requirements</summary>

Temporary files are unencrypted. Check clipboard and folder sync. Save to a local folder that supports hard links. On Windows, each operation makes a temporary copy of the entire input. Allow enough free space on a fixed NTFS drive.

If a crash or cleanup failure leaves files behind, close all VS Code windows. Check the system temp folder (`%LOCALAPPDATA%` on Windows) and the destination folder if saving to another volume. Only remove unused folders from your own session starting with `goose-parade-input-`, `goose-parade-edit-` or `goose-parade-save-`.

</details>

## 日本語で使う

<details>
<summary>表を開く・絞り込む・SQL で集計する</summary>

重要なデータはバックアップし、信頼できるファイルを開いてください。デスクトップ版 VS Code 1.150.0 以降の 1.x、macOS（Apple Silicon）と Windows 11 x64 に対応しています。

- **Parquet** は VS Code を起動してから、エクスプローラーでクリックします。
- **バイナリ警告が出たら**　Windows で新しいプロファイルの初回起動時に Parquet を指定すると、警告が出ることがあります。そのタブを右クリックし、「エディターを再度開く…（Reopen Editor With…）」から **GOOSE PARADE** を選びます。再起動や既定のエディターの変更は不要です。起動後に別のファイルを開くには **Ctrl+O** を使えます。
- **CSV** はファイルを右クリックし、「ファイルを開くアプリケーションの選択…（Open With…）」から **GOOSE PARADE** を選びます。文字化けするときは **Shift_JIS (CP932)** を試してください。
- **Data** は 100 行ずつ表示します。列名横のメニューでファイル全体を絞り込み、並べ替えられます。
- **SQL** で今開いている表 `data` を読み取り専用で集計できます。Data の絞り込みは反映されません。表示・コピー・CSV 保存は **結果の先頭 100 行まで** です。

**v0.12.2 から更新する方へ**　表示言語の初期設定が「自動」に変わりました。これまで未設定の場合、新しいタブは VS Code が日本語なら日本語、それ以外なら英語で開きます。日本語で使い続けるには、設定の `goose-parade.language` で **日本語** を選びます。選択済みの **日本語**・**English** は維持されます。設定を変更しても、開いているタブの言語は変わりません。

</details>

<details>
<summary>別名保存の範囲・データの取り扱い</summary>

**Data → セル編集** でセルをダブルクリックし、Enter で確定します。編集は 200 セルまでです。タブを閉じると未保存の変更は失われます。**別名で保存** してコピーを開き、内容を確認してください。

- 別名保存と形式変換は、絞り込みや並べ替えにかかわらず **原本の順で全行** を出力します。
- Parquet の独自メタデータは失われ、未編集の列でも型の注釈や日時の単位が変わることがあります。
- CSV の編集は「全列を文字列で読む」を使います。コピーや CSV 保存時に Excel 数式対策で列名や値の先頭に `'` が付くことがあります。

閲覧・編集・SQL は端末内で処理し、拡張は外部通信や利用状況の送信を行いません。VS Code はこのページの画像を GitHub から取得します。**Codex 連携は初期設定でオフ**です。手動で添付すると依頼ファイルとそのパスが Codex 拡張に渡ります。原本や行データは自動添付されません。送信前に内容と Codex 側の設定を確認してください。

一時ファイルは暗号化されません。クリップボードとフォルダーの同期設定を確認し、ハードリンク対応のローカルフォルダーに保存します。Windows は操作ごとに入力全体を一時コピーするため、固定 NTFS ドライブに十分な空きが必要です。

強制終了や削除失敗で一時ファイルが残った場合は、VS Code をすべて閉じてから Windows は `%LOCALAPPDATA%`、macOS はシステムの一時領域を確認します。別のボリュームに保存した場合は保存先も確認してください。`goose-parade-input-`、`goose-parade-edit-`、`goose-parade-save-` で始まるフォルダーのうち、自分の操作で作成し、使用中でないと確認できたものだけを削除してください。

</details>

[よくある質問](https://uedworks.com/goose-parade/faq) · [Manual updates / 手動更新](https://github.com/uedworks/goose-parade/releases)

## Feedback

- [Write a review / レビューを書く](https://marketplace.visualstudio.com/items?itemName=uedworks.goose-parade&ssr=false#review-details)
- [Report a bug or suggest a change / 不具合・要望](https://github.com/uedworks/goose-parade/issues/new/choose)
- [Report a vulnerability privately / 脆弱性の非公開報告](https://github.com/uedworks/goose-parade/security)

Use synthetic examples in public issues. Leave out real data, work queries, paths and credentials.

公開の Issue には架空のデータを使い、実データ・業務の SQL・パス・認証情報を含めないでください。脆弱性は **Report a vulnerability** から非公開で報告してください。

**MIT License** · Project code, README artwork, the duck icon and the GOOSE PARADE wordmark. See `LICENSE.txt`, `THIRD_PARTY_NOTICES.txt` and `NATIVE_NOTICES.txt` in the VSIX's `extension/` folder.
