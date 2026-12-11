import { Check, Copy } from 'lucide-react';
import { Fragment, useMemo, type ReactNode } from 'react';
import { highlight } from '../../lib/highlight.ts';
import { parseMarkdown, type Block, type Inline } from '../../lib/markdown.ts';

interface MarkdownProps {
  text: string;
  /** Copy a code block through the extension host; `id` identifies the block. */
  onCopy?: (id: string, text: string) => void;
  copiedId?: string | null;
  /** Prefix for code-block copy ids (unique per message). */
  idPrefix: string;
}

function renderInline(nodes: Inline[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return <Fragment key={index}>{node.text}</Fragment>;
      case 'br':
        return <br key={index} />;
      case 'code':
        return <code key={index} className="md-inline-code">{node.text}</code>;
      case 'strong':
        return <strong key={index}>{renderInline(node.children)}</strong>;
      case 'em':
        return <em key={index}>{renderInline(node.children)}</em>;
      case 'del':
        return <del key={index}>{renderInline(node.children)}</del>;
      case 'link':
        // VS Code opens webview links in the external browser.
        return (
          <a key={index} href={node.href} title={node.href} rel="noreferrer noopener">
            {renderInline(node.children)}
          </a>
        );
    }
  });
}

function CodeBlock({ lang, code, id, onCopy, copied }: { lang: string; code: string; id: string; onCopy?: MarkdownProps['onCopy']; copied: boolean }) {
  const tokens = useMemo(() => highlight(code, lang), [code, lang]);
  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span>{lang || 'text'}</span>
        {onCopy && (
          <button
            type="button"
            className="md-code-copy"
            onClick={() => onCopy(id, code)}
            aria-label={copied ? 'Code copied' : 'Copy code'}
            title={copied ? 'Copied' : 'Copy code'}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        )}
      </div>
      <pre>
        <code>
          {tokens.map((token, index) =>
            token.kind === 'plain' ? (
              <Fragment key={index}>{token.text}</Fragment>
            ) : (
              <span key={index} className={`tok-${token.kind}`}>
                {token.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}

function renderBlocks(blocks: Block[], props: MarkdownProps, path: string): ReactNode[] {
  return blocks.map((block, index) => {
    const key = `${path}${index}`;
    switch (block.type) {
      case 'heading': {
        const Tag = `h${Math.min(6, block.level + 2)}` as 'h3';
        return <Tag key={key} className="md-heading">{renderInline(block.children)}</Tag>;
      }
      case 'paragraph':
        return <p key={key}>{renderInline(block.children)}</p>;
      case 'code': {
        const id = `${props.idPrefix}-code-${key}`;
        return <CodeBlock key={key} id={id} lang={block.lang} code={block.code} onCopy={props.onCopy} copied={props.copiedId === id} />;
      }
      case 'list': {
        const items = block.items.map((item, i) => <li key={i}>{renderInline(item)}</li>);
        return block.ordered ? (
          <ol key={key} start={block.start}>{items}</ol>
        ) : (
          <ul key={key}>{items}</ul>
        );
      }
      case 'quote':
        return <blockquote key={key}>{renderBlocks(block.blocks, props, `${key}.`)}</blockquote>;
      case 'hr':
        return <hr key={key} />;
      case 'table':
        return (
          <div key={key} className="md-table-wrap">
            <table>
              <thead>
                <tr>
                  {block.header.map((cell, i) => (
                    <th key={i} style={{ textAlign: block.align[i] ?? undefined }}>{renderInline(cell)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, i) => (
                      <td key={i} style={{ textAlign: block.align[i] ?? undefined }}>{renderInline(cell)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

/** Renders model output as Markdown using React elements only (no raw HTML). */
export default function Markdown(props: MarkdownProps) {
  const blocks = useMemo(() => parseMarkdown(props.text), [props.text]);
  return <div className="markdown-body">{renderBlocks(blocks, props, '')}</div>;
}
