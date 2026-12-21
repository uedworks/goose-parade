# GOOSE PARADE

UEDWORKS · Extension ID `uedworks.goose-parade`

デスクトップ版 VS Code でローカルの Parquet と CSV を閲覧・検品し、セルの変更を新しいファイルに保存できます。原本は変更しません。Explorer で `.parquet` を開くと、Data から 100 行ずつ閲覧でき、Schema と Metadata で構造とファイルの情報を確認できます。

Data と SQL では数値型を右揃えで表示し、文字列として読み込んだ商品コードなどは先頭のゼロを保持します。Metadata の長い値は「長い値を展開」で確認できます。折りたたんだままでもコピーの対象は展開時と同じです。

## インストールと更新 / Installation and updates

GitHub Releases からお使いの OS・CPU に合う VSIX を取得し、VS Code の「拡張機能」→「…」→「VSIX からのインストール」で選択します。更新時も同じ手順で新しい版を選びます。拡張機能の検索欄で `@id:uedworks.goose-parade` を検索し、バージョンを確認できます。

Download the VSIX for your OS and CPU from GitHub Releases. In VS Code, choose **Extensions → … → Install from VSIX…**. Repeat with a newer VSIX to update. Search for `@id:uedworks.goose-parade` in Extensions to check the installed version.

### 一時ファイルと保存先 / Temporary files and saving

Windows では、読み込み中に差し替わった別ファイルを取り込まないように、操作ごとに参照する入力全体をコピーします。ページ移動にも時間と空き容量が必要です。Shift_JIS は UTF-8 に展開したサイズで見積もり、同時に使う入力と出力の合計に余裕を持たせてください。Windows PowerShell 5.1 で固定ディスクの NTFS 上に本人専用の一時フォルダーを作ります。権限を確認できないときは処理を止めます。

保存にはハードリンク対応のローカルフォルダーを選んでください。別のボリュームでは保存先にも出力分の空きが必要です。既存名は上書きしません。容量不足のときは空きを確保して再試行してください。「保存しましたが、一時ファイルを削除できませんでした」と表示された場合、再保存は不要です。

一時ファイルは平文です。終了・中断時に削除を試みますが、強制終了や削除失敗で残ることがあります。VS Code をすべて閉じ、Windows は `%LOCALAPPDATA%`、macOS はシステムの一時領域、別ボリュームへの保存時は保存先フォルダーも確認してください。`goose-parade-input-`、`goose-parade-edit-`、`goose-parade-save-` で始まるフォルダーのうち、自分の操作で作成され、使用中でないことを確認できたものだけを削除してください。

On Windows, each operation copies all referenced inputs to prevent a replacement at the original path from being read. Paging large files can take time. Allow room for all concurrent inputs (UTF-8 size for Shift_JIS) and outputs. Windows PowerShell 5.1 creates a private folder on a fixed NTFS drive. Processing stops if permissions cannot be verified.

Choose a local destination that supports hard links. Saving across volumes needs room for another copy at the destination. Existing names are never overwritten. If space runs out, free space and retry. If the file was saved but cleanup failed, do not save again.

Temporary files are unencrypted. A crash or failed cleanup can leave them behind. Close all VS Code windows and check `%LOCALAPPDATA%` on Windows or the system temporary directory on macOS. For cross-volume saves also check the destination folder. Only remove `goose-parade-input-`, `goose-parade-edit-` or `goose-parade-save-` folders you can verify belong to your own completed operations.

## カラーテーマ / Color theme

ライトとダークの切り替えは VS Code のカラーテーマに連動します。コマンドパレットで「配色テーマ」または「Color Theme」を検索し、テーマを選んでください。

GOOSE PARADE follows the VS Code color theme. Search for “Color Theme” in the Command Palette to switch themes.

## 表示言語 / Display language

初期設定は日本語です。VS Code の設定で `goose-parade.language` を検索し、**日本語** または **English** を選びます。次に開く GOOSE PARADE の画面と、その画面から保存する Markdown に反映されます。開いている画面の言語と入力中の SQL は変わりません。ファイル名、列名、データ、SQL は翻訳しません。

To use English, search for `goose-parade.language` in VS Code Settings, select **English**, then open a new GOOSE PARADE editor. In settings.json, use `"goose-parade.language": "en"`. Existing editors keep their language and current query.

## SQL 作成の依頼と取り込み

SQL 作成の依頼機能は初期設定でオフです。GOOSE PARADE 右上の歯車を開き、「エージェント連携」をオンにし、「対象エージェント」で Codex を選んで「保存」します。現在選べる拡張は Codex のみです。チャットに依頼文を添付するには、VS Code に Codex 拡張をインストールしておく必要があります。設定を保存するだけではエージェントは起動しません。

VS Code のユーザー設定 `goose-parade.agentIntegration` と `goose-parade.agentProvider` に連動し、すべてのワークスペースに適用されます。ワークスペース側からは有効にできません。オフにすると依頼ボタンが消え、依頼文の生成・コピー・添付が無効になります。開いている依頼画面は閉じて下書きを消去します。SQL エディターの入力内容は保持されます。

1. Parquet または CSV を 1 件、GOOSE PARADE の通常のエディターで開きます。SQL タブの「SQL 作成を依頼」を選びます。複数テーブルや Explorer の「GOOSE PARADE で SQL を開く」は対象外です。
2. 目的を入力し、必要な列だけを選びます。「保存・添付する依頼文を確認」で列名、型、入力内容に機密情報がないか確認します。依頼文のテーブル名は `data` です。原本の名前やパス、行データ、編集中の SQL は自動で含めません。
3. 「Codex に添付」を選ぶと、開いたファイルを含むワークスペースフォルダーの `.goose-parade/requests/001/request.md` に保存し、SQL タブを開いたまま、保存した依頼ファイルを Codex に添付します。次の依頼は 002 以降です。ワークスペース外のファイルでは保存先フォルダーを選びます。依頼文の冒頭に SQL の作成と保存先を明記しています。添付だけで送ると作業の確認を求められる場合があります。添付と送信範囲を確認し、チャットで「添付に沿って query.sql を作成して」と送信します。
4. 同じフォルダーに `query.sql` ができると通知されます。SQL タブで「依頼 001 の SQL を確認する」→「入力欄に反映」と進み、必要に応じて編集してから「実行」します。初回の回答が検知されない場合は「更新を確認」を押してください。反映後は通知欄が消えます。同じファイルに別の SQL が保存されると「依頼 001 の修正版 SQL を確認する」が表示されます。再度反映するまで編集中の SQL は保持されます。
5. 各エディターで最後に保存した依頼だけが対象です。エディターを閉じる、テーブル構成や CSV 設定を変更する、連携をオフにする、のいずれかで監視は終了します。依頼と回答のファイルは残ります。不要になったら、右上の歯車 →「依頼履歴を削除…」で保存先と件数を確認して削除できます。

「保存のみ」でも同じフォルダーに保存し、回答を監視します。「依頼文をコピー」では、同じ目的と選択列を使い、チャットに SQL 本文だけを返すよう依頼します。ファイルの保存も監視も行いません。どちらも Codex を起動しません。クリップボードや保存先の同期にご注意ください。Codex の自動コンテキスト、権限、外部送信は Codex 側の設定に従います。GOOSE PARADE はチャットを送信せず、生成された SQL を自動実行しません。

保存時に `.goose-parade/.gitignore` がなければ作成します。既存の除外設定は変更しません。Git 管理下では信頼済みワークスペースでローカルの Git を使い、依頼・回答の両方が除外され、配下に追跡済みの項目がないことを確認します。確認できない場合もコピーは使えます。

列名と型はそれぞれ 512 文字までです。長すぎる列は選択できません。依頼文全体が長すぎる場合は列を減らしてください。プレビューと現在の列が一致しないときは、依頼画面を開き直します。

Codex 拡張 26.1215.41732 で添付コマンドの動作を確認しました。利用できない場合は「保存のみ」または「依頼文をコピー」を使えます。Git が標準の場所にない場合は、VS Code のユーザー設定 `git.path` に Git 実行ファイルの絶対パスを指定してください。

「依頼履歴を削除…」は連携がオフでも使えます。現在のワークスペースフォルダー内で、複数のファイルから保存した依頼と回答がまとめて対象になります。ワークスペース外では `.goose-parade` の親フォルダーを選びます。削除は取り消せません。SQL 入力欄、実行履歴、Codex のチャットは残ります。依頼番号の再利用を防ぐため空の番号フォルダーは残します。別のファイルが混在する履歴や未保存の変更がある履歴などはスキップします。

**English** — Open the gear in the upper right, turn on Agent integration, select Codex under Agent extension and choose Save. This updates VS Code user settings for all workspaces. Codex is currently the only supported extension. Install it in VS Code to attach requests to the chat. In a single Parquet or CSV editor, choose SQL → Draft SQL, enter a goal and select columns. Review the request and choose Attach to Codex. The extension saves `.goose-parade/requests/001/request.md` under the containing workspace folder and attaches the file without opening a Markdown tab. Check the attachment and Codex context, then send “Create query.sql as requested in the attachment.” Codex may ask for confirmation if the message body is empty. When Codex writes a sibling `query.sql`, choose Review SQL for request 001 → Replace editor contents. Run manually. After applying, the notice disappears. If the same file changes, a button lets you review the revision without overwriting your edits. Only the latest saved request per editor is watched. Save only also watches for a reply. Copy request asks for SQL in the chat reply and uses the clipboard only. Turning integration off hides the controls, clears the draft and stops watching. Your SQL and saved files remain.

Names and types are limited to 512 characters each. Reduce the selection if the draft is too large. Reopen the dialog if the preview no longer matches the columns. Attachment was tested with Codex 26.1215.41732. Save or copy the request if the command is unavailable. For other Git installations set an absolute executable path in the VS Code user setting `git.path`.

Choose **Clear requests…** in settings, even with integration off, to permanently remove saved requests and replies across files in the current workspace folder. Outside a workspace, select the parent of `.goose-parade`. Check the folder and count before confirming. Unsaved documents and folders with unrelated files are skipped. Empty numbered folders prevent ID reuse. SQL text, execution history and Codex chats remain.

## Parquet のセル編集

1. Data で対象行を探し、**セル編集**を押します。並べ替えや絞り込みは先に行ってください。編集中もページを移動できます。
2. セルをダブルクリックするか、矢印キーで選択して F2 または Enter を押します。入力後に Enter で適用、Shift+Enter で改行、Esc でキャンセルできます。空文字と NULL は区別します。NULL にする場合はチェックを付けます。
3. 変更したセルは左の線と右上の三角で示します。表の上に保存対象の全行数と、型・メタデータに関する注意を表示します。圧縮形式などの変更点は「保存の詳細」で確認できます。**元に戻す**で直近の操作から取り消せます。**編集を終了**では変更を破棄する前に確認します。VS Code のタブを閉じると未保存の変更が失われるのでご注意ください。
4. **別名で保存**で新しい `.parquet` を指定します。原本の全行を元の順序で書き出します。保存後も画面には原本が表示されます。変更後の内容を SQL や検査で使う場合は、保存したコピーを開いてください。

全列が NULL 許可で、文字列・真偽値・64 ビットまでの整数・DECIMAL・FLOAT・DOUBLE・DATE・TIMESTAMP の組み合わせが対象です。日付は `YYYY-MM-DD`、日時は `YYYY-MM-DD HH:MM:SS`（小数秒は 6 桁まで）で入力します。浮動小数点は元の型の精度で丸められます。ネスト、フィールド ID、INT96、列名の重複や予約列 `file_row_number` などがある Parquet は閲覧専用です。省略されたセルや復帰文字を含むセルは編集できません。

1 回に変更できるのは 200 セルまでです。入力は 4,000 文字相当（UTF-16）、512 列、展開時と出力時は各 256 MiB までです。別名保存では DuckDB が全列を書き直します。**編集していない列でも、日時の単位（ミリ秒からマイクロ秒など）や小数の格納形式、型の注釈が変わることがあります。** 厳密なスキーマ一致が必要な場合は、利用先でコピーのスキーマを確認してください。独自メタデータは引き継がず、圧縮形式や行グループも変わることがあります。原本の変更を検知した場合は保存を中止します。

**English** — In Data, choose **Edit cells**. Double-click a cell or press F2. Enter applies a value, Shift+Enter inserts a line break, and Esc cancels. Select **Save as Parquet** to write all rows in source order to a new file. The original stays open. Custom metadata is omitted. DuckDB may change timestamp units, decimal storage, type annotations, compression and row groups even in unedited columns. Check the output schema before using it with a strict reader. Closing the tab discards unsaved changes.

## CSV を開く

Explorer で `.csv` を右クリックし、**別のエディターで開く…（Open With…）→ GOOSE PARADE** を選びます。普段使っている CSV エディターの関連付けは変更しません。SQL から始めたいときは「GOOSE PARADE で SQL を開く」を選びます。

**Data と SQL の上部**に、選択中の CSV の読み込み設定が表示されます。複数のファイルを開いているときは、右上の一覧で設定したいファイルを選んでください。

- 「文字コード」の初期値は UTF-8（BOM 付きも可）です。Windows の日本語 CSV で文字化けや読み込みエラーが出たときは **Shift_JIS (CP932)** に切り替えてください。自動判定はしません。圧縮ファイルは対象外です。
- 区切りの初期値はカンマです。列が 1 つにまとまる場合は、セミコロン・タブ・パイプにも切り替えられます。引用符は二重引用符です。引用符のない空欄は NULL、`""` は文字列モードでは空文字です。
- 「先頭行を列名にする」をオフにすると、先頭行もデータになります。空の列名や重複する列名には DuckDB が名前や連番を付けるため、実際の名前を Schema で確認してください。
- 「全列を文字列で読む」は初期状態でオンです。商品コードの先頭ゼロや長い番号を保持できます。数値順に並べたり合計したりするには、これをオフにして型を自動推定するか、SQL で必要な列だけ数値に変換します。型推定が合わない場合はオンに戻してください。
- 設定は開いている画面のファイルごとに保持します。変更時は SQL の入力を残し、並べ替え・絞り込み、実行結果と検査結果をクリアして読み直します。SQL は自動再実行しません。

CSV は総行数を調べるためにファイル全体を読みます。大きなファイルではページ移動や検査にも時間がかかることがあります。Schema の NULL 欄は制約の定義がないため「—」です。Metadata ではファイルサイズと読み込み設定を確認できます。

Shift_JIS は読み込みのたびに端末内で UTF-8 の一時ファイルに変換します。原本と変換後はそれぞれ 256 MiB までです。処理終了時に一時ファイルを削除します。

**English** — Right-click a CSV in Explorer and choose **Open With… → GOOSE PARADE**. Select UTF-8 (default) or Shift_JIS (CP932), the delimiter and header options on Data or SQL. Keep **All columns as text** on to preserve IDs, or turn it off to infer types. To join a CSV with Parquet, select both files and choose **Open SQL in GOOSE PARADE**.

## CSV と Parquet の相互変換

1. Data で変換元を選びます。編集中の変更を含めたい場合は、先に別名で保存し、そのコピーを開いてください。
2. CSV では、文字コード、区切り、列名を確認して **Parquet に変換** を押します。表示中の列名を使うため、空の列名や重複には名前や連番が付きます。先頭ゼロや長い番号を保つには、既定の「全列を文字列で読む」をオンのままにします。オフにすると Schema の推定型を使い、値の表記や精度が変わることがあります。
3. Parquet では **CSV に変換** を押し、UTF-8（BOM 付き）か Shift_JIS（CP932、BOM なし）を選びます。列名付き、カンマ区切り、CRLF で保存します。NULL は空欄、空文字は `""` です。入れ子の値も文字列になり、元の型やメタデータは引き継ぎません。
4. **保存先を選ぶ…** で新しいファイル名を指定します。CSV 出力で Excel 数式対策が値を変更する場合は対象件数を確認できます。Shift_JIS で表せない文字があれば保存を中止します。UTF-8 で保存し直してください。

**並べ替えや絞り込みにかかわらず、原本の全行を元の順序で書き出します。** 画面で省略された値も全文が対象です。変換後も原本を表示します。既存ファイルは上書きできません。入力・出力はそれぞれ 256 MiB、出力 CSV は改行込みで 1 レコード 2,000,000 バイト（UTF-8 換算）までです。保存先の選択と確認待ちを除き、20 秒で処理の中断を要求します。

**English** — In Data, choose **Convert to Parquet** or **Convert to CSV**, then **Choose destination…**. All source rows are saved in original order to a new file, ignoring filters and sorting. CSV input uses the current import settings. CSV output has a header and uses UTF-8 with BOM or Shift_JIS (CP932). CSV drops Parquet types and metadata. If a character cannot be encoded, retry with UTF-8. Input and output are limited to 256 MiB each.

## CSV のセル編集

1. Data で区切りとヘッダーを確認し、**全列を文字列で読む**をオンにします。型推定中は編集できません。並べ替え・絞り込みは編集を始める前に行います。
2. **セル編集**を選び、ダブルクリックか F2 で値を変更します。Enter で適用、Shift+Enter で改行、Esc でキャンセルできます。空文字にするには入力を空にし、NULL にするにはチェックを付けます。
3. ページを移動しても変更は残ります。「元に戻す」で取り消せます。**タブを閉じると未保存の変更は失われます。**
4. **別名で保存**で未使用の `.csv` ファイル名を指定します。絞り込み中でも全行を原本の順で保存します。保存後は原本が表示されます。保存したコピーを開くときも、同じ区切りとヘッダー設定を選んでください。

文字コード、BOM の有無、区切り、ヘッダー、レコードの改行を引き継ぎます。Shift_JIS で同じ文字に複数のバイト表現がある場合は、再出力時に表現が統一されます。表せない文字は置き換えずに保存を中止します。編集内容は画面に残ります。

**Excel 数式対策**は既定でオンです。未編集の列名や値も対象になり、数式と判定した箇所には先頭に `'` が付きます。別の区切り記号を含む値に引用符が付くこともあります。保存先を選んだ後、先頭に `'` を付ける列名とセルがある場合だけ、合計件数を表示します。**対策を適用して保存**を選ぶとファイルを作成します。キャンセルしても編集内容は残ります。

1 回に 200 セルまで変更できます。各入力は 4,000 文字相当（UTF-16）までで、省略されたセルは編集できません。入力・出力はそれぞれ 256 MiB、512 列、出力は 1 レコードあたり改行を含めて 2,000,000 バイトまでです。読み込み時の行・列と照合できない CSV や、編集開始後に原本が変わった場合は保存を中止します。

**English** — In Data, enable **All columns as text** and choose **Edit cells**. Double-click or press F2 to edit, then press Enter to apply. **Save as CSV** writes all records in their original order to a new file, preserving the delimiter, header and BOM settings. Excel formula protection also applies to unchanged headers and values. If any fields need an apostrophe, review the count and choose **Save with protection** or cancel to keep editing. Closing the tab discards unsaved changes.

## データの閲覧

Data の列名横のボタンから、昇順・降順とフィルターを指定できます。並べ替えは 1 列、フィルターは列ごとに 1 条件で、全条件に一致した行をファイル全体から抽出します。「含む」は大文字と小文字を区別しません。比較は列の型に従い、NULL は専用の条件で選べます。右上の総行数はファイル全体、表の上の件数は絞り込み後の件数です。Data の条件は SQL に影響しません。

Schema の NULL 欄には、Parquet の最上位列が NULL を許す場合に YES、許さない場合に NO を表示します。入れ子の子要素の制約は表示しません。

## ファイルの検品と比較

**Profile** で検査の種類を選び「検査する」を押します。右上で選んだファイルの全行が対象です。Data の絞り込みやページ位置は影響しません。

- 「列の統計」では列ごとの NULL 数・率、NULL を除くユニーク数、最小値・最大値、数値列の平均・母標準偏差を確認できます。BIGINT・UBIGINT・DECIMAL の平均は元の小数桁数に最大 20 桁を加えて丸めます。母標準偏差は有限値を対象とした近似値です。平均と母標準偏差の長い小数は、画面上で小数第 4 位まで丸めた値に `≈` を付けます。元の集計値はセルにマウスを重ねると確認でき、コピーと Markdown 保存にも使われます。横にスクロールしても列名が残ります。
- 「値の分布」では列を選び、NULL を含む全行に占める割合と件数を頻度順に最大 10 件確認できます。
- 「主キー候補の検査」ではキー列を 1 つ以上選びます。キーの一部でも NULL の行は別に数え、残りの行から重複した組数と各組の 2 行目以降の件数を集計します。重複例は最大 10 組です。

## データの比較

1. **Compare** を開き、**＋ 追加**で比較相手を選びます。変更前と変更後のファイルは中央の矢印で入れ替えられます。
2. **行データ比較**で **キー列を選ぶ** を押します。たとえば伝票番号ごとの店舗名を調べる場合は「伝票番号」を選びます。同じ伝票番号に複数の明細がある場合は「明細番号」も選びます。
3. **比較する**を押します。追加・削除・変更・一致の件数は行単位です。変更は同じキーで値が変わったセルだけを次のように表示します。

| 伝票番号 | 変更列 | 変更前 | 変更後 |
| --- | --- | --- | --- |
| 10002 | 店舗 | 未確認 | 吉祥寺 |
| 10009 | 店舗 | 未確認 | 鎌倉 |

変更後にだけあるキーは追加、変更前にだけあるキーは削除です。キー自体が変わると削除と追加になります。キーに重複や NULL がある場合は比較を中止します。別の列を選ぶか、**指定なし（行全体）**に戻してください。

- **キー列を指定しない場合**は、同一行の出現回数も含めて片方にだけある行を調べます。1 セルが変わると変更前と変更後の両方に 1 行ずつ出ます。
- **スキーマ比較**では列名・型・列順と Parquet の最上位列の NULL 制約を確認します。値を調べるには「行データ比較」に切り替えます。列名や型が違う場合は、行データ比較でも列の違いを表示します。
- **比較範囲**は両ファイルの全行です。表示ページやフィルター、行の順序は影響しません。列は名前で対応付けます。画面と Markdown には、変更は最大 50 セル、追加・削除とキーなしの差分は各最大 50 行の例が出ます。

**English** — Open **Compare**, add the second file, then set **Before** and **After**. Choose **Compare rows → Choose key columns**, select a unique, non-null key (one or more columns) and select **Compare**. The summary counts rows. The tables show up to 50 changed cells and 50 rows each for additions and removals. Without a key, whole rows are compared including duplicates. **Compare schema** checks column definitions only.

検査中は「中断」を選べます。検査は 20 秒でタイムアウトし、データ量や値の種類が多いとメモリ上限で終了することがあります。検査結果は範囲コピーでき、「Markdown 保存」で新規のローカルファイルに保存できます。保存内容には表に表示した値や差分例が含まれ、長いセルは画面と同じく 4,000 文字で省略されます。共有前に内容を確認してください。

## ファイルと SQL のテーブル名

Explorer で複数の `.parquet` や `.csv` を選択し、右クリックで「GOOSE PARADE で SQL を開く」を選びます。コマンドパレットからもファイルを選択できます。開いているファイルに追加する場合は SQL タブの「テーブル」から「Parquet・CSV を追加」を選びます。

- 初期 SQL とクリック挿入には、シングルクォートで囲んだファイルパスを使います。先頭のファイルを含む VS Code ワークスペースフォルダーを基準にします。該当するフォルダーがないときは、最初に選択したファイルの共通ディレクトリを使います。基準外に追加したファイルは絶対パスで表示します。
- 選択済みのパスだけを参照できます。表示された相対パス、先頭に `./` を付けた形、選択時の絶対パスに対応しています。フォルダー探索、ワイルドカード展開、URL、SQL からの直接のファイル読み込み関数には対応しません。
- 「テーブル」ではパスと別名を確認できます。鉛筆で別名を変更し、× で一覧から解除できます。元ファイルは変わりません。通常のエディターの元ファイルと最後の 1 件は解除できません。
- 選択したファイルが差し替わった場合やリンク先が変わった場合は、対象を一覧から解除して選び直してください。元ファイルの場合はエディターを開き直してください。
- FROM の横のパスをクリックすると初期 SQL の対象が切り替わります。編集中は選択範囲かカーソル位置に挿入します。長いパスの先頭を省略している場合も、登録されたパス全体が入ります。ファイル名の `'` は `''` にエスケープします。
- Data・Schema・Metadata の対象は右上で切り替えます。従来の別名（例 `orders`、`orders_2`）も使えます。通常のエディターの `data` は最初に開いたファイルを指します。

例えば別のディレクトリに同名のファイルがある場合は、次のように参照できます。

```sql
SELECT a.order_id, a.amount, b.amount
FROM 'year=2025/part-000.parquet' AS a
JOIN 'year=2026/part-000.parquet' AS b ON a.order_id = b.order_id
```

同じ列名・列順・型のファイルをまとめて読む場合は「テーブル」で UNION ALL と表示される名前を使います。`orders_01.parquet` と `orders_02.parquet` なら `orders_union` です。重複行も残ります。一括参照名も変更できます。ファイルを追加・解除すると現在の一覧から一括参照名を作り直します。異なるスキーマの場合は個別のテーブルから必要な列を選び、JOIN や UNION を使います。

## SQL の実行と保存

SQL の入力欄で **Ctrl+Space** または **Ctrl+Shift+Space** を押すと「列名を挿入」の候補を開けます。Mac でも Control キーを使います。↑↓ で移動し、Tab またはクリックで挿入、Esc で閉じます。「自動補完」がオンのときは、列名を 2 文字以上入力すると前方一致する列名と型を表示します。

**補完・プレビュー**の初期値は「自動」です。画面に登録したファイルの表示パスやテーブル名を `FROM` に書くと、列名候補とプレビューが切り替わります。入力中の SQL は実行しません。

- **JOIN** では参照する複数のテーブルから候補が出ます。例えば `FROM 'sales.parquet' AS s JOIN 'products.csv' p` と書いて SELECT の列を選ぶと、同じ商品コードでも `s.商品コード` と `p.商品コード` を区別できます。後者を選ぶと `p."商品コード"` が入ります。
- **別名**に続けて `p.` と入力すると、ドットの直後に `p` の列だけが表示されます。自動補完オフの場合はドットの直後で Ctrl+Space を押します。別名には AS の有無、二重引用符、日本語を使えます。
- **別名を付けずにパスで JOIN** した場合、列の挿入時にテーブル名も二重引用符で囲みます。例えばテーブル名を予約語の `order` に変更しても、`"order"."商品コード"` の形で挿入できます。
- **ソースプレビュー**は通常 FROM のファイルを表示し、別名のドットに続けて列を入力している間はその参照先を表示します。Data で開いているファイルでは、並べ替えや絞り込みを反映した表示中のページを再利用します。ほかのファイルは先頭 20 行までを表示します。列見出しをクリックすると、列名を二重引用符で囲んでカーソル位置に挿入します。選択範囲があれば置き換えます。
- **手動で選ぶ**場合は SQL 画面上部の「補完・プレビュー」でファイルを選びます。プレビューと通常の列候補が固定されます。明示的に `p.` と入力した場合の候補はその別名を優先します。自動に戻すには「自動」を選びます。Data の表示対象、SQL 文、直前の実行結果はファイルの選択だけでは変わりません。
- **補完の範囲**は入力中の SELECT から判別できる登録済みのテーブルです。CTE やサブクエリの出力列、計算式の別名は推測しません。参照元が判別できない場合は Data のファイルを基準にします。未登録のパスから列を取得することはありません。

参照元の読み込みに失敗した場合は、ファイルや設定を確認してから、ソースプレビューの **再読み込み** を押してください。**Ctrl+Space** や **列名を挿入** でも、候補の取得に失敗した参照先を再読み込みできます。入力中の SQL はそのまま残ります。

実行すると **実行結果** に切り替わります。SQL のエラーや中断のメッセージもここに表示します。下部のタブでソースと結果を行き来でき、コピーは表示中の表が対象です。CSV 保存は実行結果で使えます。次の SQL 実行や、テーブルの追加・削除・名前変更、CSV の読み込み設定の変更で結果はクリアされます。

**English** — With **Columns and preview** set to **Auto**, completion follows FROM and JOIN. Type `p.` to show columns for alias `p`, or press Ctrl+Space to open suggestions manually. Use **Source preview** to inspect sample values and click a column heading to insert it. If loading fails, click **Reload** in the preview or press Ctrl+Space to retry suggestions. Select **Results** to return to the latest query output. You can view, copy and export the first 100 result rows. If there are more rows, the result summary indicates that the same limit applies to CSV.

一覧にあるテーブルを対象に、読み取り専用の `SELECT` を実行できます。未選択のファイルはパスを入力しても参照できません。実行ボタンの横に示すとおり、結果の表示・コピー・CSV 保存は先頭 100 行までです。101 行以上ある場合は結果欄にもその旨を表示します。`Ctrl+Enter`／`⌘Enter` でも実行でき、処理中は「中断」を選べます。入力中はキーワード、文字列、コメントなどを色分けし、結果の横に実行時間を表示します。

スカラーサブクエリ、EXISTS、NOT EXISTS、IN の中でも、選択済みのテーブルを参照できます。

「実行履歴」から、同じエディターで成功した直近 20 件の SQL を入力欄に戻せます。選んだだけでは実行されません。履歴は重複を除き、履歴の消去またはエディターを閉じると破棄します。ファイルの追加・解除・テーブル名の変更で前の結果はクリアされます。

「CSV 保存」は直近の実行結果を、ヘッダー付きの新しいローカルファイルに保存します。対象は結果の先頭 100 行までです。長いセルは画面上では 4,000 文字で省略しますが、CSV には全文を出力します。保存ボタンの横で UTF-8（BOM 付き）または Shift_JIS（CP932）を選べます。改行は CRLF で、NULL は空欄、空文字は `""` です。

画面上部の「Excel 数式対策」は、表のコピーと CSV 保存に共通で、エディターを開くとオンです。数式として解釈されるおそれのある列名や値の先頭に `'` を付けます。負数など通常の符号付き数値はそのままです。原本・画面表示・Markdown は変わりません。CSV の別名保存と SQL 結果の CSV 保存では、アポストロフィを付ける場合だけ件数を確認できます。コピー時に確認は出ません。加工せず出力する場合はオフにしてください。

表計算ソフトや読み込み方法によっては `'` が表示されたり、再保存後に数式として解釈されたりする場合があります。信頼できないデータは文字列として取り込んでください。

コピーした内容は OS の設定により別の端末に同期される場合があります。CSV や Markdown を共有フォルダーやクラウド同期先に保存すると、データやサンプルが共有・転送される場合があります。機密情報を扱う前に端末の同期設定と保存先を確認してください。

表ではセルをドラッグするか、`Shift` と矢印キーで範囲を選択して `Ctrl+C`（macOS は `⌘C`）でコピーできます。表の右上の［コピー］メニューでは、選択範囲、ヘッダー付き、列全体の TSV コピーと全選択を操作できます。列全体のコピーは選択した列の表示中の全行が対象です。列名のクリックで列を、セルで `Shift+Space` を押すと行を選択できます。`Ctrl+A`／`⌘A` で現在の表を全選択できます。

大きな表は画面の近くの行だけを描画します。コピー範囲は画面外も含む表示中のページまたは現在の SQL 結果です。画面に `NULL` と表示されているセルは文字列 `NULL` になります。Excel が貼り付け時に型を推定する設定では、先頭ゼロや長い番号、日付に見える文字列が変換される場合があります。

## ライセンス / License

GOOSE PARADE の自作コードと拡張に同梱するアヒルのアイコン（PNG・画面内 SVG）には MIT License が適用されます。改変や再配布の際は著作権表示と許諾文を含めてください。VSIX 内の `extension/LICENSE.txt` に全文、`extension/THIRD_PARTY_NOTICES.txt` に第三者製ソフトウェアと各ライセンスの場所を記載しています。紹介サイトの文字ロゴや 3D 素材は対象外です。

The MIT License covers the original GOOSE PARADE code and the duck icons bundled with the extension (PNG and inline SVG). Keep the copyright and permission notices when modifying or redistributing them. See `extension/LICENSE.txt` in the VSIX for the full terms and `extension/THIRD_PARTY_NOTICES.txt` for third-party licenses. The website’s wordmarks and 3D assets are outside this license.

DuckDB 本体やネイティブバイナリ内のライブラリ・データの通知は `extension/NATIVE_NOTICES.txt` に収録しています。再配布時にはこれらの文書も保持してください。

See `extension/NATIVE_NOTICES.txt` for DuckDB and the libraries and data embedded in the native binaries. Keep these notices when redistributing the extension.
