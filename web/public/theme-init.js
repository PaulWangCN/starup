// 在样式加载前应用主题与阅读偏好，避免首屏闪烁（外置于 /theme-init.js 以兼容严格 CSP script-src 'self'）
// 主题默认浅色；仅当用户此前显式选择过 dark，或选择 system 且系统为深色时，才恢复深色。
try {
  var root = document.documentElement;
  var t = localStorage.getItem('starup.theme');
  var dark = false;
  if (t === 'dark') dark = true;
  else if (t === 'system') {
    try {
      dark = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches;
    } catch (e2) {
      dark = false;
    }
  }
  root.dataset.theme = dark ? 'dark' : 'light';
} catch (e) {}

// 阅读偏好（宽度 / 内容字号 / 信息密度 / 动效）：与 web/src/lib/readingPrefs.ts 的默认值保持一致。
try {
  var root2 = document.documentElement;
  var prefs = { width: 'standard', fontSize: 'standard', density: 'comfortable', motion: 'system' };
  var raw = localStorage.getItem('starup.reading');
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        if (parsed.width === 'standard' || parsed.width === 'wide' || parsed.width === 'full') prefs.width = parsed.width;
        if (parsed.fontSize === 'small' || parsed.fontSize === 'standard' || parsed.fontSize === 'large') prefs.fontSize = parsed.fontSize;
        if (parsed.density === 'comfortable' || parsed.density === 'compact') prefs.density = parsed.density;
        if (parsed.motion === 'system' || parsed.motion === 'reduce') prefs.motion = parsed.motion;
      }
    } catch (e3) {}
  }
  root2.dataset.readWidth = prefs.width;
  root2.dataset.readFontSize = prefs.fontSize;
  root2.dataset.density = prefs.density;
  root2.dataset.motion = prefs.motion;
} catch (e4) {}
