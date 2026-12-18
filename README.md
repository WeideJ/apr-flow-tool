# APR Flow Explorer

輔助學習 Synopsys ICC2 APR 流程的本機網頁工具。

## 環境需求

- **Python** 已在 Python 3.13 驗證。請在終端機用 `python --version` 確認安裝。
- **Windows** 雙擊啟動使用 Windows 內建的 PowerShell 5.1。
- **瀏覽器** 建議使用 Chrome。

工具使用 Python 標準函式庫，含筆記用的 SQLite。設計資料使用課程專案 `ARC_icc2`。

## 檔案目錄

1. 下載工具的 ZIP 並解壓縮。若課程資料還是壓縮檔，也先解壓成 `ARC_icc2` 資料夾。
2. 開啟 `ARC_icc2` 所在的上一層資料夾，把解壓取得的 `apr-flow-explorer` 資料夾整個複製到這裡。完成後，應該能在同一個檔案總管視窗看到這兩個資料夾。

```text
課程工作資料夾/                 ← 名稱可自訂
├─ ARC_icc2/                   ← 課程專案
│  └─ icc2/
│     ├─ Makefile
│     ├─ rm_setup/
│     └─ rm_icc2_pnr_scripts/
└─ apr-flow-explorer/          ← 從工具 ZIP 解壓取得
   ├─ start.cmd               ← 雙擊這個檔案
   ├─ app.py
   └─ web/
```

## 啟動

在檔案總管打開 `apr-flow-explorer`，雙擊 `start.cmd`。工具會開啟預設瀏覽器並自動載入。 [開啟 APR Flow Explorer](http://127.0.0.1:18765/)

## 基本操作

1. 從左側選擇 Makefile 目標或搜尋 Tcl。點流程節點或原始碼行號，可同步定位兩側。點 `source` 節點後，按「開啟子 Tcl」查看子流程。
2. 在「模擬設定」調整 `rm_setup/` 的值，查看分支高亮和變數影響。例如在 `init_design.tcl` 將 `INIT_DESIGN_INPUT` 改為 `DP_RM_NDM`，即可看到對應的載入路徑。
3. 在節點上新增文字或圖片筆記。工具會自動建立 `apr-flow-explorer/data/notes.sqlite3` 儲存筆記，請將工具放在可寫入的資料夾。
4. 在編輯器儲存 Tcl 後，點「重新載入專案」同步更新圖和原始碼。

工具以唯讀方式分析設計檔。流程圖上無法靜態判定的分支會標為 `Runtime-Dependent`。 [詳細操作與分析範圍](apr-flow-explorer/README.md)

## 其他啟動方式

也可以在上圖的「課程工作資料夾」開啟終端機。若資料放在別處，`--project` 指向你的 `ARC_icc2` 資料夾。用 `--port` 可更改預設的 `18765` 連接埠。前景執行時按 `Ctrl+C` 停止。

```powershell
python -B ./apr-flow-explorer/app.py --open
python -B ./apr-flow-explorer/app.py --project "D:/Courses/APR/ARC_icc2" --port 18766 --open
```

## 課程資料

課程提供的 `ARC_icc2/` 是獨立的設計資料，其中部分 Tcl 包含 Synopsys 的著作權及分發聲明。
