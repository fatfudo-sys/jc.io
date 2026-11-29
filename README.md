# Johnny Chan Designer World — 真實多人連線 GitHub Pages 部署包

此壓縮包為完整單檔版本（`index.html`），內建 **WebRTC（PeerJS）免後端即時多人連線**，直接上傳到 GitHub Pages 即可與朋友在同一個 3D 星球上即時互動！

## 多人連線玩法
- 點擊畫面右上角 **「🌐 多人連線」** → 輸入暱稱 → 按 **「建立房間（房主）」**。
- 點擊 **「🔗 複製邀請連結」** 傳給朋友（連結會自動帶入 `?room=JC-XXXX`），朋友打開就會直接加入你的 3D 星球。
- 支援即時同步：**角色位置／步行方向／五套造型**、**即時聊天室與頭頂氣泡／表情反應**、**合蓋木頭方塊**與**種花**。

## GitHub Pages 快速部署（3 步驟）
1. 在 GitHub 建立公開儲存庫（如 `johnny-chan-world`）。
2. 解壓縮並將 `index.html` 與 `.nojekyll` 上傳到儲存庫根目錄並 Commit。
3. 前往 **Settings → Pages**，選擇 **Deploy from a branch** → `main` → `/ (root)` → **Save**，等待約 1–2 分鐘即可上線。
