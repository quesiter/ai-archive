import { Children, Fragment, isValidElement, memo, useMemo, useState, type ReactNode } from "react";
import type { Components } from "react-markdown";
import { codexFileLink, codexOutputFiles } from "@chatarchive/contracts";
import type { Attachment } from "./conversation-attachments.js";
import { MarkdownContent } from "./markdown-content.js";
import { safeExternalHref } from "./shared-ui.js";

// Paint common lexical tokens as text nodes; cap decoration on very large snippets.
function highlightCode(code: string): ReactNode[] {
  const tokens = /(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/|^\s*#[^\n]*)|(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(?<number>\b(?:0x[0-9a-f]+|\d+(?:\.\d+)?)\b)|(?<keyword>\b(?:async|await|break|case|catch|class|const|continue|def|delete|else|enum|export|false|for|from|function|if|import|in|interface|let|new|null|None|package|private|public|raise|return|select|static|struct|switch|throw|true|try|type|var|void|where|while|with|yield)\b)/gim;
  const nodes: ReactNode[] = [];
  let offset = 0;
  // Bound the number of React elements even for dense minified output.
  for (const match of code.slice(0, 32_768).matchAll(tokens)) {
    if (nodes.length >= 1500) break;
    const index = match.index;
    if (index > offset) nodes.push(code.slice(offset, index));
    const kind = Object.keys(match.groups ?? {}).find(key => match.groups?.[key] !== undefined);
    nodes.push(<span key={index} className={`syntax-${kind}`}>{match[0]}</span>);
    offset = index + match[0].length;
  }
  nodes.push(code.slice(offset));
  return nodes;
}

export function CodeBlock({ code, language }: { code: string; language?: string | null | undefined }) {
  const tokens = useMemo(() => highlightCode(code), [code]);
  const [message, setMessage] = useState("");
  return <div className="archive-code"><div className="code-toolbar"><small>{language || "代码"}</small>
    <span role="status">{message}</span><button type="button" className="secondary small" onClick={async () => {
      try { await navigator.clipboard.writeText(code); setMessage("已复制"); }
      catch { setMessage("无法访问剪贴板，可选中代码手动复制。"); }
    }}>复制</button></div>
    <pre tabIndex={0} role="region" aria-label={language ? `${language} 代码` : "代码"}><code>{tokens}</code></pre>
  </div>;
}

const components: Components = {
  a: ({ href, children }) => { const safe = safeExternalHref(href); return safe ? <a href={safe} rel="noopener noreferrer" target="_blank">{children}</a> : <>{children}</>; },
  img: ({ alt }) => <span>{alt || "[归档图片]"}</span>,
  pre: ({ children }) => {
    if (isValidElement<{ children?: ReactNode; className?: string }>(children) && typeof children.props.children === "string") {
      return <CodeBlock code={children.props.children.replace(/\n$/, "")} language={children.props.className?.replace(/^language-/, "")} />;
    }
    return <pre tabIndex={0} role="region" aria-label="预格式化文本">{children}</pre>;
  },
};

// A drive letter would otherwise be stripped as an unknown URL scheme. Keep
// local references only for matching, never as the href or src of a DOM node.
function codexUrl(url: string) {
  return codexFileLink(url) ? url : safeExternalHref(url) ?? "";
}

function codexComponents(files: Attachment[] | null): Components {
  function local(url: string, label: ReactNode, image: boolean) {
    const ref = codexFileLink(url);
    if (!ref) return null;
    const matches = files?.filter(file => file.filename === ref.filename);
    const file = matches?.length === 1 ? matches[0] : undefined;
    if (file) {
      // Images already have a preview and download control in the attachment
      // list. Keep Markdown image labels valid even inside a linked image.
      if (image) return <span>{label || ref.filename}</span>;
      return <a href={`/api/v1/attachments/${file.id}`} download>{label || ref.filename}</a>;
    }
    const status = !matches ? "附件状态待确认" : matches.length ? "同名文件，请在下方选择" : "原件未归档";
    return <span>{label || ref.filename} <small className="local-file-status">（{status}）</small></span>;
  }
  return {
    ...components,
    p: ({ children }) => <p>{Children.map(children, child => {
      if (typeof child !== "string" || !child.includes(":codex-file-citation{")) return child;
      const pieces: ReactNode[] = [];
      let pos = 0;
      for (const ref of codexOutputFiles(child)) {
        pieces.push(child.slice(pos, ref.start), <Fragment key={ref.start}>{local(ref.url, ref.file.filename, false)}</Fragment>);
        pos = ref.end;
      }
      return [...pieces, child.slice(pos)];
    })}</p>,
    a: ({ href, children }) => {
      const link = href && local(href, children, false);
      if (link) return link;
      const safe = safeExternalHref(href);
      return safe ? <a href={safe} rel="noopener noreferrer" target="_blank">{children}</a> : <>{children}</>;
    },
    img: ({ src, alt }) => (typeof src === "string" && local(src, alt, true)) || <span>{alt || "[归档图片]"}</span>,
  };
}

export const ArchiveMarkdown = memo(function ArchiveMarkdown({ text, codexFiles }: {
  text: string; codexFiles?: Attachment[] | null | undefined;
}) {
  const options = codexFiles === undefined ? { components } : { components: codexComponents(codexFiles), urlTransform: codexUrl };
  return <div className="archive-markdown"><MarkdownContent skipHtml {...options}>{text}</MarkdownContent></div>;
});
