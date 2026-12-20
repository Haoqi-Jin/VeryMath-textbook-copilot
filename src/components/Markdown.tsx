import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import type { Book } from '../lib/types';
import MathFormula, { LatexCode, mathText, rehypeMathSource } from './MathFormula';

const mathComponents: Components = {
  span: ({ node, children, ...props }) => typeof node?.properties.dataLatex === 'string'
    ? <MathFormula source={node.properties.dataLatex} display={props.className === 'math-source-block'}>{children}</MathFormula>
    : <span {...props}>{children}</span>,
  pre: ({ node, children, ...props }) => {
    const code = node?.children[0];
    const classes = code?.type === 'element' ? code.properties.className : undefined;
    return code && Array.isArray(classes) && classes.some(name => ['language-latex', 'language-tex'].includes(String(name)))
      ? <LatexCode source={mathText(code).replace(/\n$/, '')}/>
      : <pre {...props}>{children}</pre>;
  },
};

function repairMathFence(content: string) {
  let codeFence = '';
  let mathFence = '';
  return content.split('\n').map(line => {
    const fence = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (codeFence) {
      if (fence && fence[1][0] === codeFence[0] && fence[1].length >= codeFence.length && !fence[2].trim()) codeFence = '';
      return line;
    }
    if (mathFence) {
      // 模型偶尔在公式结束标记后多写一个反引号，避免后续正文被吞进公式。
      const closing = line.match(/^( {0,3})(\${2,})(`?)([\t \r]*)$/);
      if (closing && closing[2].length >= mathFence.length) {
        mathFence = '';
        return `${closing[1]}${closing[2]}${closing[4]}`;
      }
      return line;
    }
    if (fence && (fence[1][0] === '~' || !fence[2].includes('`'))) codeFence = fence[1];
    else mathFence = line.match(/^ {0,3}(\${2,})[\t \r]*$/)?.[1] || '';
    return line;
  }).join('\n');
}

function isEscaped(text: string, index: number) {
  let count = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === '\\'; cursor -= 1) count += 1;
  return count % 2 === 1;
}

// remark-math 只把独占一行的 $$ 当作块级公式。模型常把公式内容直接写在开头/结尾的 $$ 中间，
// 一旦这种多行公式出现，$$ 就会被当成行内定界符，吞掉后面的整段正文并让 KaTeX 报红。
// 这里跳过代码，统一把 $$…$$ 与 \[…\] 拆成独占行，把 \(…\) 变成行内 $…$。
function normalizeMath(content: string) {
  let output = '';
  let index = 0;
  let codeFence: { char: string; length: number } | null = null;
  while (index < content.length) {
    const lineStart = index === 0 || content[index - 1] === '\n';
    const eol = lineStart ? content.indexOf('\n', index) : -1;
    const lineEnd = eol === -1 ? content.length : eol;
    const line = lineStart ? content.slice(index, lineEnd) : '';
    if (lineStart) {
      if (codeFence) {
        const close = line.match(/^ {0,3}(`{3,}|~{3,})[\t ]*$/);
        if (close && close[1][0] === codeFence.char && close[1].length >= codeFence.length) codeFence = null;
        const chunk = line + (eol === -1 ? '' : '\n');
        output += chunk; index += chunk.length;
        continue;
      }
      const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (open) {
        codeFence = { char: open[1][0], length: open[1].length };
        const chunk = line + (eol === -1 ? '' : '\n');
        output += chunk; index += chunk.length;
        continue;
      }
    }
    if (codeFence) { output += content[index]; index += 1; continue; }
    const char = content[index];
    if (char === '`') {
      let length = 1;
      while (content[index + length] === '`') length += 1;
      const run = content.slice(index, index + length);
      const close = content.indexOf(run, index + length);
      if (close !== -1) { output += content.slice(index, close + length); index = close + length; continue; }
      output += run; index += length; continue;
    }
    if (char === '$' && content[index + 1] === '$' && !isEscaped(content, index)) {
      let close = index + 2;
      let found = -1;
      while (close < content.length - 1) {
        if (content[close] === '$' && content[close + 1] === '$' && !isEscaped(content, close)) { found = close; break; }
        close += 1;
      }
      if (found !== -1) {
        const inner = content.slice(index + 2, found).replace(/^\n+/, '').replace(/\n+$/, '');
        if (output && !output.endsWith('\n')) output += '\n';
        if (output && !output.endsWith('\n\n')) output += '\n';
        output += `$$\n${inner}\n$$\n\n`;
        index = found + 2;
        while (index < content.length && content[index] === '\n') index += 1;
        continue;
      }
    }
    if (char === '\\') {
      const next = content[index + 1];
      if ((next === '[' || next === '(') && !isEscaped(content, index)) {
        const close = content.indexOf(next === '[' ? '\\]' : '\\)', index + 2);
        if (close !== -1) {
          const inner = content.slice(index + 2, close);
          if (next === '[') {
            if (output && !output.endsWith('\n')) output += '\n';
            if (output && !output.endsWith('\n\n')) output += '\n';
            output += `$$\n${inner.trim()}\n$$\n\n`;
          } else output += `$${inner.replace(/\s*\n\s*/g, ' ')}$`;
          index = close + 2; continue;
        }
      }
    }
    output += char; index += 1;
  }
  return output;
}

function Markdown({ children, book }: { children: string; book?: Book }) {
  const content = normalizeMath(repairMathFence(children));
  function courseUrl(value?: string) {
    if (!value || !book?.directory || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return value;
    const ending = value.search(/[?#]/);
    const suffix = ending < 0 ? '' : value.slice(ending);
    let path;
    try { path = decodeURIComponent(ending < 0 ? value : value.slice(0, ending)); }
    catch { return value; }
    if (path === `${book.directory}/textbook.pdf`) return `${book.url}${suffix}`;
    const referencePrefix = `${book.directory}/references/`;
    const reference = path.startsWith(referencePrefix) ? path.slice(referencePrefix.length)
      : path.startsWith('references/') ? path.slice('references/'.length)
      : path.startsWith('./references/') ? path.slice('./references/'.length) : undefined;
    if (reference !== undefined) {
      const parts = reference.split('/');
      if (parts.length !== 2 || !/^[a-f0-9-]{36}$/.test(parts[0]) || !parts[1] || parts[1] === '.' || parts[1] === '..') return undefined;
      return `/api/courses/${encodeURIComponent(book.id)}/references/${parts[0]}/file${suffix}`;
    }
    const outputs = `${book.directory}/outputs/`;
    const relative = path.startsWith(outputs) ? path.slice(outputs.length) : path.startsWith('outputs/') ? path.slice(8) : path.startsWith('/') ? undefined : path.replace(/^\.\//, '');
    if (!relative) return value;
    if (relative.split('/').some(part => !part || part === '.' || part === '..')) return undefined;
    return `/api/courses/${encodeURIComponent(book.id)}/outputs/${relative.split('/').map(encodeURIComponent).join('/')}${suffix}`;
  }
  return <div className="markdown"><ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]} rehypePlugins={[rehypeMathSource, rehypeKatex]} components={{
    ...mathComponents,
    a: ({ children, href }) => <a href={courseUrl(href)} target="_blank" rel="noreferrer">{children}</a>,
    img: ({ src, alt }) => <img src={courseUrl(src)} alt={alt || ''} loading="lazy" />,
  }}>{content}</ReactMarkdown></div>;
}

export default memo(Markdown);
