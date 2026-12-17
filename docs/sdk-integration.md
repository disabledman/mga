# SDK 串接：會員登入

給負責網站前端的工程師。SDK 的基本嵌入方式見 [README「嵌入 SDK」](../README.md#嵌入-sdk)。

Dashboard 統計頁的「每日不重覆登入數」完全依賴網站呼叫 `identify`，SDK 的 `init` 也要設定 `allowIdentify: true`。

## 會員登入（`identify`）

- **何時呼叫**：登入成功時、已登入狀態下每次載入頁面時（代碼只存在頁面記憶體，重新整理就消失）、登出時傳 `null`。
- **同意前也可以呼叫**：代碼先記在頁面記憶體（不寫 Cookie、不送出）；使用者同意後，同意前暫存的事件與之後的事件會自動帶上代碼，不必再呼叫一次。`init` 之前呼叫（SDK 尚未載入、指令在佇列中）也有效。
- **拒絕追蹤或 `opt_out`** 會清除代碼；之後再同意需重新呼叫 `identify`。
- `allowIdentify` 未開時代碼不會送出。最長 64 字元；`null`、`undefined`、空字串為登出，數字會轉成字串，其他型別忽略。
- 建議傳雜湊過的會員代碼，不要傳 Email 或手機號碼；會員 ID 是流水號時，最好由後端以伺服器端密鑰（HMAC）產生代碼。

Vue 3 + Pinia 範例（登入、登出、已登入狀態下開站都會同步）：

```ts
// src/analytics.ts
export async function identifyMember(memberId: string | number | null) {
  const w = window as Window & { analytics?: (...args: unknown[]) => void };
  if (memberId == null || memberId === '') return w.analytics?.('identify', null);
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('mga:' + memberId));
  w.analytics?.('identify', [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join(''));
}

// App.vue 或 main.ts
watch(() => auth.user?.id ?? null, (id) => void identifyMember(id), { immediate: true });
```
