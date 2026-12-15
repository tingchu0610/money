// Maneki Neko：Google 登入設定（這些都是公開的值，不是密碼）
// api：登入伺服器（Cloudflare Worker）網址，結尾不要加 /
// clientId：Google OAuth 用戶端 ID
// pickerKey：Google Picker 用的 API 金鑰（限制只能從你的網站使用）
// appId：Google Cloud 專案編號（數字）
// 全部留空的話，App 只會顯示舊的 Apps Script 連線方式。
window.LEDGER_CONFIG = {
  api: 'https://money-api.db-370.workers.dev',
  clientId: '272187275464-6u8ud2vklpe374kpm3bhvs9921eb4t1t.apps.googleusercontent.com',
  pickerKey: 'AIzaSyCcGl5H9JJfFZj9uGQvSf07QgshSj6BtfA',
  appId: '272187275464',
  contact: 'db@doublebearstudio.com'   // 隱私權政策上的聯絡信箱
};
