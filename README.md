# 我的觀看紀錄：LINE 版

把觀看紀錄 App 搬到 LINE。你和老婆在專用群組點連結就能打開 App，也可以直接在群組裡打指令查進度、加集數。全部使用免費方案。

## 資料夾內容

| 資料夾 | 內容 | 放上 GitHub？ |
| --- | --- | --- |
| `docs/` | App 網頁（`index.html`）和設定檔（`config.js`） | 要 |
| `supabase/` | 資料庫結構（`schema.sql`）和兩個後端程式 | 要 |
| `.github/` | 每 3 天自動存取資料庫，避免免費專案被暫停 | 要 |
| `scripts/` | 搬家程式和資料快照 | **不要**（含個人資料） |
| `covers/` | 48 張系列封面，搬家時上傳用 | **不要** |

---

## 設定步驟

整個流程大約 1 小時。每一步做完都可以先停下來，下次再繼續。

### 1. 先備份現在的資料

打開 Claude 版的觀看紀錄 App，按最下面的「匯出備份」，把 JSON 檔存好。搬家時會用到。如果之後沒有再改過資料，也可以直接用 `scripts/snapshot-2026-12-21.json`。

### 2. 建立 Supabase 專案

1. 到 [supabase.com](https://supabase.com) 註冊（可以用 GitHub 帳號登入，不用綁信用卡）。
2. 按 **New project**，名稱填 `watchlog`，地區選 **Tokyo** 或 **Singapore**，設一組資料庫密碼（記下來）。
3. 等專案建好後，左側選 **SQL Editor**，把 `supabase/schema.sql` 整份貼上，按 **Run**。
4. 到 **Project Settings → API Keys**（舊版後台叫 **API**），記下這三個值：
   - **Project URL**，例如 `https://abcdxyz.supabase.co`（`abcdxyz` 就是專案代碼）
   - **anon public key**（新版後台叫 **Publishable key**）
   - **service_role key**（新版後台叫 **Secret key**）：這組可以改任何資料，**不能給別人、不能放上 GitHub**，只在第 7 步搬家時用。

### 3. 把網頁放上 GitHub Pages

1. 在 GitHub 建一個新的**公開**專案（Public repository），名稱例如 `watchlog`。
2. 把 `docs/`、`supabase/`、`.github/`、`README.md`、`.gitignore` 上傳上去。`scripts/` 和 `covers/` 不要上傳。
3. 專案的 **Settings → Pages**：Source 選 **Deploy from a branch**，Branch 選 `main`、資料夾選 `/docs`，按 Save。
4. 幾分鐘後會出現網址，例如 `https://你的帳號.github.io/watchlog/`。記下來。

### 4. 設定 LINE

到 [LINE Developers](https://developers.line.biz/console/) 用你的 LINE 帳號登入，按 **Create a new provider**（名稱隨意，例如「觀看紀錄」）。

**4-1. LINE Login（打開 App 用）**

1. 在這個 Provider 下建立 **LINE Login** channel，App types 勾 **Web app**。
2. 到 **Basic settings** 記下 **Channel ID**。
3. 到 **LIFF** 分頁按 **Add**：
   - Size：**Full**
   - Endpoint URL：第 3 步的 GitHub Pages 網址
   - Scopes：勾 **openid** 和 **profile**
   - 其他維持預設
4. 建好後記下 **LIFF ID**（例如 `2001234567-AbCdEfGh`）。App 網址就是 `https://liff.line.me/你的LIFF ID`。
5. **把 channel 狀態從 Developing 改成 Published**（頁面上方的開關）。沒有改的話，只有你自己能登入，老婆會被擋住。

**4-2. Messaging API（聊天室機器人用）**

1. 到 [LINE Official Account Manager](https://manager.line.biz/) 建立一個官方帳號（免費的輕用量方案），名稱例如「觀看紀錄」。
2. 在官方帳號的 **設定 → Messaging API** 按「啟用 Messaging API」，選第 4 步建立的同一個 Provider。
3. 同一頁的 **設定 → 回應設定**：
   - 「Webhook」開啟
   - 「自動回應訊息」關閉
   - 「加入好友的歡迎訊息」可以關閉
4. **設定 → 帳號設定**：「加入群組或多人聊天室」改成**允許**。
5. 回到 LINE Developers，打開這個 Messaging API channel：
   - **Basic settings** 記下 **Channel secret**
   - **Messaging API** 分頁最下面按 **Issue**，記下 **Channel access token (long-lived)**

### 5. 填寫網頁設定

在 GitHub 上編輯 `docs/config.js`，填入第 2 步的 Project URL、anon key，和第 4 步的 LIFF ID，然後儲存（Commit）。

### 6. 部署兩個後端程式

在 Supabase 後台操作，不用安裝任何東西：

1. 左側選 **Edge Functions → Secrets**，新增這四個：

   | 名稱 | 值 |
   | --- | --- |
   | `LINE_LOGIN_CHANNEL_ID` | 4-1 的 Channel ID |
   | `LINE_CHANNEL_SECRET` | 4-2 的 Channel secret |
   | `LINE_CHANNEL_ACCESS_TOKEN` | 4-2 的 Channel access token |
   | `LIFF_URL` | `https://liff.line.me/你的LIFF ID` |
   | `SB_SECRET_KEY` | Supabase 的 Secret key（`sb_secret_` 開頭，在 Project Settings → API Keys） |

2. **Edge Functions → Deploy a new function → Via Editor**：
   - 名稱填 `auth-line`，把 `supabase/functions/auth-line/index.ts` 整份貼上，按 Deploy。
   - 再建一個 `line-webhook`，貼上 `supabase/functions/line-webhook/index.ts`，按 Deploy。
3. 兩個函式都要打開各自的設定，把 **Enforce JWT verification（驗證 JWT）關掉**。沒關的話 LINE 和 App 都會被擋下來。
4. 回到 LINE Developers 的 Messaging API 分頁，**Webhook URL** 填 `https://專案代碼.supabase.co/functions/v1/line-webhook`，按 **Verify** 應該會顯示 Success，再把 **Use webhook** 打開。

> 會用指令列的話，也可以在這個資料夾執行 `npx supabase login`、`npx supabase link --project-ref 專案代碼`，再用 `npx supabase functions deploy auth-line` 和 `npx supabase functions deploy line-webhook` 部署。

### 7. 核准你自己，再搬資料

1. 在手機 LINE 打開 `https://liff.line.me/你的LIFF ID`，第一次會顯示「已送出使用申請」。
2. 回到 Supabase → **Table Editor → members**，會看到一筆你的資料：
   - `approved` 改成 **true**
   - `name` 改成卡片上要顯示的名字，例如「Niu」
3. 在電腦上打開 `scripts` 資料夾（需要先安裝 [Node.js](https://nodejs.org/)），執行：

   ```
   npm install
   SUPABASE_URL=https://專案代碼.supabase.co SUPABASE_SERVICE_ROLE_KEY=第2步的service_role_key node migrate.mjs 第1步的備份檔.json
   ```

   Windows 的命令提示字元改用：

   ```
   set SUPABASE_URL=https://專案代碼.supabase.co
   set SUPABASE_SERVICE_ROLE_KEY=第2步的service_role_key
   node migrate.mjs 第1步的備份檔.json
   ```

4. 再打開一次 App 連結，應該就會看到所有作品和封面了。

### 8. 建立專用群組並加入機器人

用一個「你、老婆、機器人」三個人的專用群組，不要把機器人放進你們平常聊天的對話窗。機器人會收到所在群組的所有訊息，放在專用群組裡，你們的私人聊天就不會經過它，也能保有 LINE 的端對端加密。

1. 在 LINE 搜尋你的官方帳號（ID 在 Official Account Manager 首頁），加好友。
2. 建立一個新群組（名稱例如「觀看紀錄」），成員邀請老婆和這個官方帳號。
3. 傳 `#說明` 測試，機器人應該會回覆指令清單和 App 連結。
4. 把 App 連結設成群組的**公告**，以後點公告就能打開 App。
   （官方帳號的圖文選單只會出現在一對一聊天，在群組裡看不到，所以改用公告。）

### 9. 讓老婆加入

1. 請老婆點專用群組公告的 App 連結，畫面會顯示「已送出使用申請」。
2. 到 Supabase → **Table Editor → members** 找到她那一筆：`approved` 改成 **true**，`name` 改成「老婆」。
3. 請她重新打開連結。之後她在 App 或聊天室做的修改，卡片上都會顯示「老婆・今天」。

### 10. 確認自動排程（避免資料庫被暫停）

Supabase 免費專案一週沒有活動會被暫停（資料不會消失，到後台按 Resume 就恢復）。`.github/workflows/keepalive.yml` 每 3 天會自動存取一次資料庫，不需要另外設定。

到 GitHub 專案的 **Actions** 分頁，如果有提示就按「啟用」，再選 **keepalive → Run workflow** 手動跑一次，確認成功。

---
## 聊天室指令

只有 `#` 開頭的訊息才會觸發，平常聊天機器人不會回應。

| 指令 | 範例 | 效果 |
| --- | --- | --- |
| `#查 名稱` | `#查 輝夜姬` | 查系列進度 |
| `#+1 名稱` | `#+1 黑色五葉草` | 正在看的那一部加一集 |
| `#看完 名稱` | `#看完 葬送的芙莉蓮 第二季` | 把正在看的那一部標記為看完 |
| `#觀看中` | `#觀看中` | 列出所有觀看中的系列 |
| `#說明` | `#說明` | 列出指令和 App 連結 |

名稱打一部分就可以；對到好幾個系列時，機器人會列出來請你打完整一點。

## 日常注意

- **備份**：Supabase 免費方案沒有自動備份，建議每個月在 App 按一次「匯出備份」。
- **加人或移除人**：都在 Supabase → Table Editor → members 調整 `approved`。
- **service_role key 和 LINE 的 secret、token** 只放在 Supabase 的 Secrets 裡，不要貼到別的地方。
- **LINE Developers、Supabase、GitHub 帳號都開啟兩步驟驗證**：拿到這些帳號的人可以改動機器人程式。
- **不要把機器人邀請到其他群組**：它會收到所在群組的所有訊息。
