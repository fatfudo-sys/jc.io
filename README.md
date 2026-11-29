# Johnny Chan Designer World — 3D 互動作品集 (GitHub Pages 版)

可直接發布至 **GitHub Pages** 的純靜態單頁互動網頁專案（含 `index.html`、`404.html` 與 `.nojekyll`）。

## 發布至 GitHub Pages 步驟

1. 在 GitHub 建立一個新的 Repository（例如 `johnny-chan-world`）。
2. 將本壓縮檔解壓後的所有檔案（`index.html`、`404.html`、`.nojekyll`、`README.md`）上傳到 Repository 根目錄並 Push。
3. 前往 GitHub Repository 的 **Settings → Pages**。
4. 在 **Build and deployment → Source** 選擇 **Deploy from a branch**。
5. 分支選擇 `main`、資料夾選擇 `/ (root)`，點擊 **Save**。
6. 等待約 1～2 分鐘，頁面即會於 `https://<你的帳號>.github.io/<Repository名稱>/` 正式上線。

## 本地預覽方式

因瀏覽器安全性限制，建議使用簡易本地伺服器開啟（勿直接雙擊 `file://`）：

```bash
python3 -m http.server 8080
```

接著在瀏覽器開啟 `http://localhost:8080` 即可完整體驗。
