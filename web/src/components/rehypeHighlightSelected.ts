import type { Element, Root, RootContent } from 'hast';
import { createLowlight } from 'lowlight';
import { MARKDOWN_LANGUAGES } from './markdownLanguages';

/**
 * Rehype plugin that highlights fenced code blocks with only the grammars we
 * register. Unlike `rehype-highlight`, it does not pull highlight.js's full
 * `common` bundle into the client chunk; unknown fence languages are left as
 * plain code.
 */
const lowlight = createLowlight(MARKDOWN_LANGUAGES);
const PREFIX = 'hljs-';

function textOf(node: RootContent | Root): string {
  if (node.type === 'text') return node.value;
  if ('children' in node && Array.isArray(node.children)) {
    let text = '';
    for (const child of node.children) text += textOf(child);
    return text;
  }
  return '';
}

function languageOf(node: Element): string | false | undefined {
  const list = node.properties?.className;
  if (!Array.isArray(list)) return undefined;
  let name: string | undefined;
  for (const raw of list) {
    const value = String(raw);
    if (value === 'no-highlight' || value === 'nohighlight') return false;
    if (!name && value.startsWith('lang-')) name = value.slice(5);
    if (!name && value.startsWith('language-')) name = value.slice(9);
  }
  return name;
}

type CodeVisitor = (node: Element, parent: Element) => void;

function walk(node: Root | RootContent, visit: CodeVisitor, parent?: Element): void {
  if (node.type === 'element') {
    if (parent) visit(node, parent);
    for (const child of node.children) walk(child, visit, node);
  } else if (node.type === 'root') {
    for (const child of node.children) walk(child, visit);
  }
}

export default function rehypeHighlightSelected() {
  return (tree: Root): void => {
    walk(tree, (node, parent) => {
      if (node.tagName !== 'code' || parent.tagName !== 'pre') return;
      const lang = languageOf(node);
      if (!lang) return;

      const className = Array.isArray(node.properties.className) ? [...node.properties.className] : [];
      if (!className.includes('hljs')) className.unshift('hljs');
      node.properties.className = className;

      let result;
      try {
        result = lowlight.highlight(lang, textOf(node), { prefix: PREFIX });
      } catch (error) {
        if (error instanceof Error && /Unknown language/.test(error.message)) return;
        throw error;
      }
      if (result.children.length > 0) {
        node.children = result.children as typeof node.children;
      }
    });
  };
}
