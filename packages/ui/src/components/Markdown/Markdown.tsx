import * as React from 'react';
import MarkdownIt from 'markdown-it';
import type Token from 'markdown-it/lib/token.mjs';
import { Checkbox, Link, TableBody, TableCell, TableHead, TableRow } from '@mui/material';
import { CodeBlock, InlineCode, type CodeBlockProps } from '../CodeBlock';
import { CompactTable } from '../../internal/CompactTable';
import { Stack } from '../Stack';
import { Text } from '../Text';
import { Divider } from '../Divider';
import type { LinkRenderer } from '../../internal/links';
import { styles, type SurfaceProps } from '../../internal/presentation';

export interface MarkdownCodeBlockContext {
  /** Document-local identity, stable across append-only updates. */
  key: string;
  /** Unhighlighted CodeBlock text, with one final newline removed if present. */
  code: string;
  /** First word of the fence info, preserving case. Absent for unlabelled blocks. */
  language?: string;
  /** True while this block can grow at the end of a streaming document. */
  streaming: boolean;
}

export interface MarkdownProps extends Omit<SurfaceProps, 'content' | 'children'> {
  content: string;
  /** Whether more Markdown may arrive, even after a code fence closes. */
  streaming?: boolean;
  renderLink?: LinkRenderer;
  onLinkClick?: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => void;
  allowedProtocols?: readonly string[];
  renderImage?: (image: { src: string; alt: string; title?: string }) => React.ReactNode;
  codeBlockProps?: Omit<CodeBlockProps, 'code' | 'language'>;
  /** Wrap or replace a fenced or indented block. Return a component to use hooks. */
  renderCodeBlock?: (block: MarkdownCodeBlockContext, defaultBlock: React.ReactNode) => React.ReactNode;
  headingLevelOffset?: number;
}
const parser = new MarkdownIt({ html: false, linkify: true }).disable('replacements');
// Let the parser identify eligible delimiters. Escaped marks, inline code,
// intraword underscores and completed links retain their CommonMark meaning.
parser.core.ruler.before('inline', 'streaming_tail', (state) => {
  if (!state.env.streaming || /\n\s*\n$/.test(state.src)) return;
  let index = state.tokens.length - 1;
  while (index >= 0 && state.tokens[index].nesting === -1) index--;
  const tail = state.tokens[index];
  if (tail?.type === 'inline') state.env.tailTokens = tail.children;
});
parser.inline.ruler2.after('balance_pairs', 'streaming_emphasis', (state) => {
  if (state.tokens !== state.env.tailTokens) return false;
  const unmatched = [];
  let pairedUntil = -1;
  for (const [index, mark] of state.delimiters.entries()) {
    if (mark.end !== -1) pairedUntil = Math.max(pairedUntil, mark.end);
    else if (index > pairedUntil && mark.open && !mark.close && (mark.marker === 42 || mark.marker === 95))
      unmatched.push(mark);
  }
  for (const mark of unmatched.reverse()) {
    const token = state.push('text', '', 0);
    token.content = String.fromCharCode(mark.marker);
    mark.end = state.delimiters.length;
    state.delimiters.push({ ...mark, token: state.tokens.length - 1, open: false, close: true, end: -1 });
  }
  return unmatched.length > 0;
});
const protocols = ['http', 'https', 'mailto'];
function safeUrl(value: string, allowed: readonly string[]) {
  try {
    const url = new URL(value);
    const scheme = url.protocol.slice(0, -1);
    if (
      !['javascript', 'data', 'vbscript', 'file', 'blob'].includes(scheme) &&
      allowed.some((p) => p.replace(/:$/, '').toLowerCase() === scheme)
    )
      return url.href;
  } catch {
    /* Relative URLs have no allowed protocol. */
  }
}
type Options = Pick<
  MarkdownProps,
  | 'renderLink'
  | 'renderImage'
  | 'renderCodeBlock'
  | 'onLinkClick'
  | 'codeBlockProps'
  | 'headingLevelOffset'
  | 'allowedProtocols'
  | 'density'
>;
function nodes(tokens: Token[], options: Options) {
  type Frame = { token: Token; key: number; children: React.ReactNode[] };
  const root: React.ReactNode[] = [],
    stack: Frame[] = [];
  const append = (node: React.ReactNode) => (stack.at(-1)?.children ?? root).push(node);
  function close(token: Token, children: React.ReactNode[], key: number) {
    if (token.hidden) return <React.Fragment key={key}>{children}</React.Fragment>;
    if (token.type === 'link_open') {
      const href = safeUrl(token.attrGet('href') ?? '', options.allowedProtocols ?? protocols);
      if (!href) return <React.Fragment key={key}>{children}</React.Fragment>;
      const props = {
        href,
        title: token.attrGet('title') ?? undefined,
        children,
        onClick: (e: React.MouseEvent<HTMLAnchorElement>) => options.onLinkClick?.(href, e)
      };
      return (
        <React.Fragment key={key}>
          {options.renderLink ? options.renderLink(props) : <Link color="inherit" {...props} />}
        </React.Fragment>
      );
    }
    if (token.tag === 'table')
      return (
        <CompactTable key={key} aria-label="Markdown table" density={options.density} axis="x" focusable>
          {children}
        </CompactTable>
      );
    if (token.tag === 'td' || token.tag === 'th') {
      const align = token.attrGet('style')?.replace('text-align:', '');
      return (
        <TableCell
          key={key}
          align={align === 'left' || align === 'center' || align === 'right' ? align : undefined}
        >
          {children}
        </TableCell>
      );
    }
    if (token.tag === 'thead') return <TableHead key={key}>{children}</TableHead>;
    if (token.tag === 'tbody') return <TableBody key={key}>{children}</TableBody>;
    if (token.tag === 'tr') return <TableRow key={key}>{children}</TableRow>;
    if (token.tag === 'p')
      return (
        <Text key={key} as="p" variant="bodySmall">
          {children}
        </Text>
      );
    if (token.type === 'heading_open') {
      const level = Math.max(1, Math.min(6, Number(token.tag[1]) + (options.headingLevelOffset ?? 0)));
      return (
        <Text key={key} as={`h${level}` as React.ElementType} variant="subtitle" sx={{ fontWeight: 700 }}>
          {children}
        </Text>
      );
    }
    const attrs = token.tag === 'ol' ? { start: Number(token.attrGet('start') ?? 1) } : {};
    return React.createElement(token.tag, { key, ...attrs }, children);
  }
  for (const [key, t] of tokens.entries()) {
    if (t.nesting === 1) {
      // A list or quote can gain children while streaming. Its closing index moves.
      stack.push({ token: t, key, children: [] });
      continue;
    }
    if (t.nesting === -1) {
      const f = stack.pop()!;
      append(close(f.token, f.children, f.key));
      continue;
    }
    switch (t.type) {
      case 'inline': {
        let inline = t.children ?? [];
        const first = inline[0];
        if (
          stack.at(-2)?.token.type === 'list_item_open' &&
          first?.type === 'text' &&
          /^\[([ xX])\]\s/.test(first.content)
        ) {
          append(
            <Checkbox
              key={'task' + key}
              size="small"
              sx={{ p: 0, verticalAlign: 'text-bottom' }}
              disabled
              checked={first.content[1] !== ' '}
              slotProps={{ input: { 'aria-label': 'Task' } }}
            />
          );
          inline = [
            Object.assign(Object.create(Object.getPrototypeOf(first)), first, { content: first.content.slice(4) }),
            ...inline.slice(1)
          ];
        }
        append(<React.Fragment key={key}>{nodes(inline, options)}</React.Fragment>);
        break;
      }
      case 'text':
        append(t.content);
        break;
      case 'softbreak':
        append('\n');
        break;
      case 'hardbreak':
        append(<br key={key} />);
        break;
      case 'hr':
        append(<Divider key={key} />);
        break;
      case 'code_inline':
        append(<InlineCode key={key}>{t.content}</InlineCode>);
        break;
      case 'fence':
      case 'code_block': {
        const code = t.content.replace(/\n$/, '');
        const language = t.info.trim().split(/\s+/)[0];
        const defaultBlock = (
          <CodeBlock
            key={key}
            density={options.density}
            {...options.codeBlockProps}
            code={code}
            language={language}
          />
        );
        if (!options.renderCodeBlock) {
          append(defaultBlock);
          break;
        }
        const block: MarkdownCodeBlockContext = {
          key: t.meta.key,
          code,
          language: language || undefined,
          streaming: t.meta.streaming
        };
        append(<React.Fragment key={block.key}>{options.renderCodeBlock(block, defaultBlock)}</React.Fragment>);
        break;
      }
      case 'image': {
        const src = safeUrl(t.attrGet('src') ?? '', options.allowedProtocols ?? protocols);
        append(
          <React.Fragment key={key}>
            {src && options.renderImage
              ? options.renderImage({ src, alt: t.content, title: t.attrGet('title') ?? undefined })
              : t.content}
          </React.Fragment>
        );
        break;
      }
    }
  }
  return root;
}

interface CodePosition {
  source: string;
  starts: number[];
  quoteDepth: number;
}

function canGrow(token: Token, { source, starts, quoteDepth }: CodePosition) {
  const [start, end] = token.map!;
  const rest = source.slice(starts[end] ?? source.length);
  // Indented code can resume after blank lines in the same container.
  // Its line map excludes these lines, including any quote prefixes.
  if (token.type === 'code_block') {
    if (/[^ \t\r\n>]/.test(rest)) return false;
    if (!quoteDepth) return !rest.includes('>');
    const prefix = '>'.repeat(quoteDepth);
    const lines = rest.replace(/[ \t]/g, '').split(/\r\n?|\n/);
    return lines.every((line, i) => line === prefix || (i === lines.length - 1 && !line));
  }
  // A fence can end implicitly at a container boundary.
  if (/[^ \t]/.test(rest)) return false;

  // markdown-it includes a closing marker in the line map but excludes it
  // from the body. A real closer follows complete lines, even in a list/quote.
  if (!source.trimEnd().endsWith(token.markup) || (token.content && !token.content.endsWith('\n'))) return true;
  const bodyLines = token.content.match(/\n/g)?.length ?? 0;
  return end - start !== bodyLines + 2;
}

const Block = React.memo(
  function Block({ tokens, options }: { tokens: Token[]; signature: string; options: Options }) {
    return <>{nodes(tokens, options)}</>;
  },
  (a, b) => a.signature === b.signature && a.options === b.options
);
export function Markdown({
  content,
  streaming,
  renderLink,
  renderImage,
  renderCodeBlock,
  onLinkClick,
  allowedProtocols,
  codeBlockProps,
  headingLevelOffset,
  density,
  sx,
  ...props
}: MarkdownProps) {
  const options = React.useMemo(
    () => ({
      renderLink,
      renderImage,
      renderCodeBlock,
      onLinkClick,
      allowedProtocols,
      codeBlockProps,
      headingLevelOffset,
      density
    }),
    [
      renderLink,
      renderImage,
      renderCodeBlock,
      onLinkClick,
      allowedProtocols,
      codeBlockProps,
      headingLevelOffset,
      density
    ]
  );
  const tailOptions = React.useMemo(
    () => ({ ...options, codeBlockProps: { streaming: true, ...codeBlockProps } }),
    [options, codeBlockProps]
  );
  const previous = React.useRef<{
    source: string;
    blocks: { tokens: Token[]; signature: string; offset: number }[];
  }>(undefined);
  const blocks = React.useMemo(() => {
    const old = previous.current;
    // A reference definition can change links anywhere in the document. In that
    // case reparse the document and let the token signature retain unaffected blocks.
    const append =
      streaming && old && content.startsWith(old.source) && !content.includes(']:') && !content.includes('\r');
    const offset = append ? (old.blocks.at(-1)?.offset ?? 0) : 0;
    const prefix = append ? old.blocks.slice(0, -1) : [];
    const tail = content.slice(offset),
      starts = [offset];
    for (const match of tail.matchAll(/\r\n?|\n/g)) starts.push(offset + match.index + match[0].length);
    const groups: Token[][] = [];
    let quoteDepth = 0;
    for (const token of parser.parse(tail, { streaming })) {
      if (token.tag === 'blockquote') quoteDepth += token.nesting;
      if (token.type === 'fence' || token.type === 'code_block') {
        // Maps are relative to the reparsed tail and omitted from the memo
        // signature. Keep the absolute opening position and growth state in it.
        token.meta = {
          key: 'code-' + starts[token.map![0]],
          streaming: Boolean(streaming && canGrow(token, { source: content, starts, quoteDepth }))
        } satisfies Pick<MarkdownCodeBlockContext, 'key' | 'streaming'>;
      }
      if (token.level === 0 && token.nesting >= 0) groups.push([]);
      groups[groups.length - 1].push(token);
    }
    return prefix.concat(
      groups.map((tokens) => ({
        tokens,
        offset: starts[tokens[0].map?.[0] ?? 0],
        signature: JSON.stringify(tokens, (key, value) => (key === 'map' ? undefined : value))
      }))
    );
  }, [content, streaming]);
  React.useLayoutEffect(() => {
    previous.current = { source: content, blocks };
  }, [content, blocks]);
  return (
    <Stack
      {...props}
      density={density}
      sx={styles(
        {
          typography: 'body2',
          overflowWrap: 'anywhere',
          '& :is(blockquote,ul,ol)': { m: 0 },
          '& :is(ul,ol,blockquote)': { paddingInlineStart: (t) => t.spacing(4) },
          '& blockquote': { borderInlineStart: '2px solid', borderColor: 'divider' }
        },
        sx
      )}
    >
      {blocks.map((block, i) => (
        <Block
          key={i}
          {...block}
          options={
            streaming && i === blocks.length - 1 && block.tokens[0].type === 'fence' ? tailOptions : options
          }
        />
      ))}
    </Stack>
  );
}
