// 在样式加载前应用主题，避免首屏闪烁（外置于 /theme-init.js 以兼容严格 CSP script-src 'self'）
try {
  var t = localStorage.getItem('starup.theme');
  document.documentElement.dataset.theme = t === 'light' ? 'light' : 'dark';
} catch (e) {}
