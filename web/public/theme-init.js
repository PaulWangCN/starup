// 在样式加载前应用主题，避免首屏闪烁（外置于 /theme-init.js 以兼容严格 CSP script-src 'self'）
// 默认浅色；仅当用户此前显式选择过 dark 时恢复深色。
try {
  var t = localStorage.getItem('starup.theme');
  document.documentElement.dataset.theme = t === 'dark' ? 'dark' : 'light';
} catch (e) {}
