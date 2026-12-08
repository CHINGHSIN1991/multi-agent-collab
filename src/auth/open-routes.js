// 不需要登入的端點。/api/* 底下的路由預設都要認證，只有列在這裡的不用。
//
// 每一項是「方法＋註冊時的路徑樣式」，要和 app.get()／app.post() 的寫法一字不差
// （例如 'POST /api/auth/:method'，不是某個實際的路徑）。認證中介層比對的是「接下來會執行的那條路由」
// 的樣式，不是自己再解析一次請求路徑，所以路徑的大小寫、結尾斜線、編碼都繞不過去。
//
// 規則：
//   * 路由真的註冊了才加進來。test/authn.test.js 會檢查這份清單和「不帶 Token 也不回 401 的路由」
//     完全相同：多列一條還不存在的，之後有人在那個路徑註冊路由就會意外變成公開的。
//   * SPEC §5.5 列的其餘端點（/api/group、/api/join…）在做到的那一天再加。
//   * 加進來之前先想：這個端點的回應對匿名訪客洩漏了什麼？有沒有以 IP 計數的限流（Day 8）？
export const OPEN_ROUTES = Object.freeze([
  'GET /api/health',
  // 帳號密碼登入。失敗次數以「帳號＋IP」與 IP 計數（src/auth/login-throttle.js）。
  'POST /api/auth/password',
  // 建立第一位管理員。要帶啟動時印在終端機的一次性設定碼；沒帶或不對一律回同一個 403。
  'POST /api/setup/first-admin',
  // 邀請連結。邀請碼是 256 位元的亂數；無效的邀請一律回同一個回應。peek 只回「有效與否、預帶的名稱」。
  'POST /api/auth/invite/peek',
  'POST /api/auth/invite',
  // 配對：新裝置發起與領取。發起有每個 IP 與全站的數量上限；領取要帶發起時拿到的配對 ID（256 位元的亂數）。
  // 輸入顯示碼的 POST /api/devices/pair/confirm 不在這裡，它要登入。
  'POST /api/auth/pair/start',
  'POST /api/auth/pair/claim',
  // 主機救援。代碼只能由主機上的腳本產生（256 位元的亂數、15 分鐘、一次性）；無效的一律回同一個 403。
  'POST /api/auth/rescue',
]);
