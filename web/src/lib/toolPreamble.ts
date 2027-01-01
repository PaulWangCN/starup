/**
 * 判断「带工具调用的助手消息」里的正文是否只是调用工具前的一句过渡语（例如 “我先看一下 runner.ts”）。
 *
 * 判定为过渡语的短文本在对话页不按正式正文展示：
 * - 仍处于同一次 run 的中间消息里时，随「执行过程」一起折叠（buildChatRenderItems）；
 * - 独立展示时压成贴着工具卡片组的弱化单行「过程说明」（AssistantBody 的 ToolPreamble）。
 *
 * 含代码块 / 标题 / 列表 / 引用 / 多段，或长度超过 320 字的正文视为实质内容（例如总控开工时输出的
 * 「任务理解与方案」中间结论），必须作为正式正文（Markdown）可见展示，不能折叠或压扁。
 */
export function isToolPreamble(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 320) return false;
  if (t.includes('```')) return false;
  if (/\n\s*\n/.test(t)) return false;
  if (/(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/.test(t)) return false;
  return true;
}
