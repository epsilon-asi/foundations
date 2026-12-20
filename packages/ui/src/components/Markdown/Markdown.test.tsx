import * as React from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { MarkdownCodeBlockContext as RootContext, MarkdownProps as RootProps } from '../../index';
import { renderWithUi } from '../../test/renderWithUi';
import { Markdown, type MarkdownCodeBlockContext, type MarkdownProps } from './index';

type Renderer = NonNullable<MarkdownProps['renderCodeBlock']>;
const fallback: Renderer = (_, defaultBlock) => defaultBlock;

afterEach(() => vi.unstubAllGlobals());

it('exposes the same typed callback through the root and markdown entries', () => {
  expectTypeOf<RootContext>().toEqualTypeOf<MarkdownCodeBlockContext>();
  expectTypeOf<RootProps>().toEqualTypeOf<MarkdownProps>();
  expectTypeOf<Renderer>().toEqualTypeOf<(block: RootContext, defaultBlock: React.ReactNode) => React.ReactNode>();
});

it.each([
  ['omitted', undefined],
  ['returning the default', fallback]
] as const)('keeps the configured block and controls with the renderer %s', async (_, renderCodeBlock) => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const action = vi.fn();
  const onWrapChange = vi.fn();
  const { container } = renderWithUi(
    <Markdown
      content={'`inline`\n\n```ts extra\n  const n = 1;\n\n```'}
      codeBlockProps={{
        title: 'Example',
        actions: <button onClick={action}>Bookmark</button>,
        onWrapChange,
        showLineNumbers: true
      }}
      renderCodeBlock={renderCodeBlock}
    />
  );
  expect(screen.getByText('inline').tagName).toBe('CODE');
  expect(screen.getByRole('region', { name: 'Example' })).toHaveAttribute('tabindex', '0');
  await waitFor(() => expect(container.querySelector('[data-token="keyword"]')).toHaveTextContent('const'));
  expect(container.querySelectorAll('pre [aria-hidden]')).toHaveLength(2);
  const wrap = screen.getByRole('button', { name: 'Wrap' });
  fireEvent.click(wrap);
  expect(wrap).toHaveAttribute('aria-pressed', 'true');
  expect(onWrapChange).toHaveBeenCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: 'Bookmark' }));
  expect(action).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
  await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Copied'));
  expect(writeText).toHaveBeenCalledWith('  const n = 1;\n');
});

it('passes the original code to the wrapper even with custom highlighting and collapse', () => {
  const highlight = vi.fn((text: string) => [{ text, kind: 'string' as const }]);
  const { container } = renderWithUi(
    <Markdown
      content={'~~~TS meta\nfirst\nsecond'}
      streaming
      codeBlockProps={{ highlight, collapsedLines: 1 }}
      renderCodeBlock={({ code }, node) => (
        <section>
          {node}
          <output>{code}</output>
        </section>
      )}
    />
  );
  expect(highlight).toHaveBeenCalledWith('first\nsecond', 'ts');
  expect(container.querySelector('output')?.textContent).toBe('first\nsecond');
  expect(container.querySelectorAll('pre [data-token="string"]')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Show all 2 lines' }));
  expect(container.querySelectorAll('pre [data-token="string"]')).toHaveLength(2);
});

it('wraps, replaces and falls back per language without intercepting inline code or unsafe URLs', () => {
  const renderLink = vi.fn((props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props} />);
  const renderImage = vi.fn((props: React.ImgHTMLAttributes<HTMLImageElement>) => <img {...props} />);
  const renderCodeBlock = vi.fn<Renderer>((block, defaultBlock) => {
    if (block.language === 'note') return <aside>{block.code}</aside>;
    if (block.language !== 'js') return defaultBlock;
    return (
      <section>
        {defaultBlock}
        <output>{block.code.length} characters</output>
      </section>
    );
  });
  const { container } = renderWithUi(
    <Markdown
      content={[
        '`inline` [ok](https://example.org) ![photo](https://example.org/p)',
        '[other](http://example.org) [local](file:///tmp/a) ![unsafe](data:text/plain,test)',
        '~~~js\nlet a\n~~~',
        '~~~note\n<b>literal</b>\n~~~',
        '~~~unknown\nhello\n~~~'
      ].join('\n\n')}
      renderLink={renderLink}
      renderImage={renderImage}
      allowedProtocols={['https', 'data', 'file']}
      renderCodeBlock={renderCodeBlock}
      codeBlockProps={{ copyable: false }}
    />
  );
  expect(renderCodeBlock.mock.calls.map(([block]) => block.language)).toEqual(['js', 'note', 'unknown']);
  expect(container.querySelector('section pre')).toHaveTextContent('let a');
  expect(container.querySelector('section > :last-child')).toHaveTextContent('5 characters');
  expect(screen.getByRole('complementary')).toHaveTextContent('<b>literal</b>');
  expect(container.querySelector('b')).toBeNull();
  expect(screen.getAllByRole('region')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Copy code' })).toBeNull();
  expect(screen.getByText('inline')).toBeVisible();
  expect(renderLink).toHaveBeenCalledOnce();
  expect(screen.getByRole('link')).toHaveAttribute('href', 'https://example.org/');
  expect(renderImage).toHaveBeenCalledOnce();
  expect(screen.getByRole('img', { name: 'photo' })).toHaveAttribute('src', 'https://example.org/p');
});

it.each([
  ['```\n```', '', undefined],
  ['~~~ JS\tfile="demo.js"  \n  a  \n\n\tb\n\n\n~~~', '  a  \n\n\tb\n\n', 'JS'],
  ['````x-custom\n``` & <i>☕️</i> "😃"\n````', '``` & <i>☕️</i> "😃"', 'x-custom'],
  ['  ~~~\n    indented\n  next\n  ~~~', '  indented\nnext', undefined],
  ['    first\n\n      second\n', 'first\n\n  second', undefined],
  ['~~~ts\r\none\rtwo\r\n~~~', 'one\ntwo', 'ts'],
  ['~~~\nunfinished  ', 'unfinished  ', undefined]
])('passes parser text for %j', (content, code, language) => {
  const renderCodeBlock = vi.fn<Renderer>(() => null);
  const { container } = renderWithUi(<Markdown content={content} renderCodeBlock={renderCodeBlock} />);
  expect(renderCodeBlock).toHaveBeenCalledExactlyOnceWith(
    { key: expect.any(String), code, language, streaming: false },
    expect.anything()
  );
  expect(container.querySelector('pre')).toBeNull();
});

function Annotation({ block, children }: { block: MarkdownCodeBlockContext; children?: React.ReactNode }) {
  const [note, setNote] = React.useState('');
  return (
    <section data-key={block.key} aria-busy={block.streaming}>
      {children}
      <output>{block.code}</output>
      <input aria-label="Note" value={note} onChange={(event) => setNote(event.target.value)} />
    </section>
  );
}

it('keeps a stateful wrapper and default Wrap state through growth, close, later text and completion', async () => {
  const opening = 'Intro [link][r]\n\n```ts';
  const renderCodeBlock: Renderer = (block, node) => (
    <Annotation key={block.key} block={block}>
      {node}
    </Annotation>
  );
  const view = (suffix: string, streaming = true) => (
    <Markdown content={opening + suffix} streaming={streaming} renderCodeBlock={renderCodeBlock} />
  );
  const { container, rerender } = renderWithUi(view(''));
  const input = screen.getByRole('textbox', { name: 'Note' });
  const wrapper = input.closest('section')!;
  expect(wrapper).toHaveAttribute('aria-busy', 'true');
  expect(wrapper.querySelector('output')).toBeEmptyDOMElement();
  fireEvent.change(input, { target: { value: 'keep' } });
  fireEvent.click(screen.getByRole('button', { name: 'Wrap' }));
  const closed = '\nconst x\n```';
  const appended = closed + '\n\nMore text\n\n[r]: https://example.org';
  for (const [suffix, streaming, code, active] of [
    ['\ncon', true, 'con', true],
    ['\nconst x\n', true, 'const x', true],
    [closed, true, 'const x', false],
    [appended, true, 'const x', false],
    [appended, false, 'const x', false]
  ] as const) {
    rerender(view(suffix, streaming));
    expect(screen.getByRole('textbox')).toBe(input);
    expect(input).toHaveValue('keep');
    expect(wrapper).toHaveAttribute('aria-busy', String(active));
    expect(wrapper.querySelector('output')?.textContent).toBe(code);
    expect(screen.getByRole('button', { name: 'Wrap' })).toHaveAttribute('aria-pressed', 'true');
    if (suffix === closed) expect(container.querySelector('[data-token]')).toBeNull();
  }
  expect(screen.getByRole('link', { name: 'link' })).toBeVisible();
  await waitFor(() => expect(container.querySelector('[data-token="keyword"]')).toHaveTextContent('const'));
});

it.each(['\n', '\r\n', '\r'])('keeps identical nested blocks independent as new siblings arrive (%j)', (lf) => {
  const view = (text: string, streaming = true) => (
    <Markdown
      content={text.replaceAll('\n', lf)}
      streaming={streaming}
      renderCodeBlock={(block) => <Annotation block={block} />}
    />
  );
  const first = 'Intro\n\n> - ~~~js\n>   same\n>   ~~~';
  const second = first + '\n> - ~~~js\n>   same\n>   ~~~';
  const { rerender, container } = renderWithUi(view(first));
  const original = screen.getByRole('textbox');
  const key = original.closest('section')!.dataset.key;
  fireEvent.change(original, { target: { value: 'first' } });
  rerender(view(second));
  const inputs = screen.getAllByRole('textbox');
  expect(inputs[0]).toBe(original);
  expect(inputs[1]).toHaveValue('');
  fireEvent.change(inputs[1], { target: { value: 'second' } });
  const more = second + '\n>\n> More\n\n~~~js\nsame';
  rerender(view(more));
  const blocks = Array.from(container.querySelectorAll('section'));
  expect(container.querySelectorAll('blockquote li section')).toHaveLength(2);
  expect(blocks[0].dataset.key).toBe(key);
  expect(new Set(blocks.map((b) => b.dataset.key))).toHaveLength(3);
  expect(blocks.map((b) => b.querySelector('output')?.textContent)).toEqual(['same', 'same', 'same']);
  expect(blocks.map((b) => b.getAttribute('aria-busy'))).toEqual(['false', 'false', 'true']);
  rerender(view(more, false));
  expect(screen.getAllByRole('textbox')[0]).toBe(original);
  expect(original).toHaveValue('first');
  expect(inputs[1]).toHaveValue('second');
  expect(blocks[2]).toHaveAttribute('aria-busy', 'false');
});

it.each([
  ['~~~\n~~~', false],
  ['~~~\n\n', true],
  ['~~~~\n~~~\n', true],
  ['~~~\n    ~~~', true],
  ['~~~\n    ~~~\n', true],
  ['~~~\nbody\n~~~~  \n', false],
  ['> ~~~\n> hi\n> ', true],
  ['> ~~~\n> hi\n> ~~~', false],
  ['> ~~~\n> hi\n\n', false],
  ['- ~~~\n  hi', true],
  ['    hello\n\n', true],
  ['>     hello\n>\n> ', true],
  ['>     hello\n\n', false],
  ['    hello\n\n> ', false],
  ['    hello\n\n[r]: https://example.org', false],
  ['    hello\n\nMore', false]
] as const)('reports growth for %j independently of codeBlockProps.streaming', (content, active) => {
  const renderCodeBlock = vi.fn<Renderer>(() => null);
  renderWithUi(
    <Markdown
      content={content}
      streaming
      codeBlockProps={{ streaming: !active }}
      renderCodeBlock={renderCodeBlock}
    />
  );
  expect(renderCodeBlock).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ streaming: active }),
    expect.anything()
  );
});
