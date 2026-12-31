// 测试环境（node）下没有 Vite 的 CSS 处理管线：用这个空占位替代静态 import 的 .css 文件，
// 让前端组件可以在 Jest 里直接加载（见 jest.config.js 的 moduleNameMapper）。
export default {};
