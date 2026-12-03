// 不需要登入的端點。/api/* 底下的路由預設都要認證，只有列在這裡的不用。
//
// 每一項是「方法＋註冊時的路徑樣式」，要和 app.get()／app.post() 的寫法一字不差
// （例如 'POST /api/auth/:method'，不是某個實際的路徑）。認證中介層比對的是「接下來會執行的那條路由」
// 的樣式，不是自己再解析一次請求路徑，所以路徑的大小寫、結尾斜線、編碼都繞不過去。
//
// 規則：
//   * 路由真的註冊了才加進來。test/authn.test.js 會檢查這份清單和「不帶 Token 也不回 401 的路由」
//     完全相同：多列一條還不存在的，之後有人在那個路徑註冊路由就會意外變成公開的。
//   * SPEC §5.5 列的其餘端點（/api/group、/api/join、/api/auth/:method…）在做到的那一天再加。
//   * 加進來之前先想：這個端點的回應對匿名訪客洩漏了什麼？有沒有以 IP 計數的限流（Day 8）？
export const OPEN_ROUTES = Object.freeze([
  'GET /api/health',
  // 帳號密碼登入。失敗次數以「帳號＋IP」與 IP 計數（src/auth/login-throttle.js）。
  'POST /api/auth/password',
  // 建立第一位管理員。要帶啟動時印在終端機的一次性設定碼；沒帶或不對一律回同一個 403。
  'POST /api/setup/first-admin',
]);
