import * as React from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, userEvent, within } from 'storybook/test';
import { Markdown, type MarkdownProps } from './Markdown';
import { ActionButton } from '../ActionButton';
import { Alert } from '../Alert';
import { Stack } from '../Stack';
import { StatusBadge } from '../StatusBadge';
import { TextArea } from '../TextArea';

import { narrowConversation, longLabel } from '../../../.storybook/conversationExamples';
import { checkStoryLayout } from '../../../.storybook/layoutAssertions';
import { withDarkUi } from '../../../.storybook/withDarkUi';

const meta = {
  title: 'Components/Markdown',
  component: Markdown,
  args: { content: '# Notes\n\nA **short** paragraph with `inline code` and a [link](https://example.org).' },
  play: checkStoryLayout
} satisfies Meta<typeof Markdown>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};
export const Extended: Story = {
  args: { content: '| Name | State |\n| --- | --- |\n| Notes | ~~Draft~~ |\n\n- [x] Reviewed\n- [ ] Shared' }
};
export const Streaming: Story = { args: { streaming: true, content: 'Draft response\n\n```ts\nconst value = 1' } };
export const LiteralHtml: Story = { args: { content: '<b>Literal markup</b>' } };
export const LongContent: Story = { args: { content: longLabel.repeat(12) } };
export const Narrow: Story = { decorators: [narrowConversation], args: { content: longLabel.repeat(12) } };
export const Dark: Story = { decorators: [withDarkUi] };

function AnnotatedBlock({ children, disabled }: { children: React.ReactNode; disabled?: boolean }) {
  const [open, setOpen] = React.useState(false);
  const [note, setNote] = React.useState('');
  return (
    <Stack gap={1}>
      {children}
      <ActionButton
        sx={{ alignSelf: 'flex-start' }}
        disabled={disabled}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? 'Hide note' : note ? 'Show note' : 'Add note'}
      </ActionButton>
      {open && <TextArea label="Review note" disabled={disabled} value={note} onChange={setNote} />}
    </Stack>
  );
}

export const Annotations: Story = {
  args: {
    content: '### Pagination\n\n```ts\nconst limit = 20\n```\n\n```ts\nconst offset = page * limit\n```',
    codeBlockProps: { showLineNumbers: true },
    renderCodeBlock: (block, defaultBlock) => <AnnotatedBlock key={block.key}>{defaultBlock}</AnnotatedBlock>
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const actions = canvas.getAllByRole('button', { name: 'Add note' });
    await expect(actions).toHaveLength(2);
    await userEvent.click(actions[0]);
    await userEvent.type(canvas.getByRole('textbox', { name: 'Review note' }), 'Check the page size.');
    await userEvent.click(canvas.getByRole('button', { name: 'Hide note' }));
    await userEvent.click(canvas.getByRole('button', { name: 'Show note' }));
    await expect(canvas.getByRole('textbox', { name: 'Review note' })).toHaveValue('Check the page size.');
    await expect(actions[1]).toHaveAttribute('aria-expanded', 'false');
    await checkStoryLayout({ canvasElement });
  }
};

export const SelectiveReplacement: Story = {
  args: {
    content: '```note\nPage numbers start at zero.\n```\n\n```ts\nconst offset = page * limit\n```',
    renderCodeBlock: (block, defaultBlock) =>
      block.language === 'note' ? (
        <Alert role="note" title="Pagination">
          {block.code}
        </Alert>
      ) : (
        defaultBlock
      )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByRole('note')).toHaveTextContent('Page numbers start at zero.');
    await expect(canvas.getByRole('region', { name: 'Code' })).toHaveTextContent('const offset = page * limit');
    await checkStoryLayout({ canvasElement });
  }
};

function StreamingExample({ content, ...props }: MarkdownProps) {
  const [step, setStep] = React.useState(0);
  const streaming = step < 2;
  return (
    <Stack>
      <Stack direction="row" align="center" wrap>
        <StatusBadge
          label={streaming ? 'Message streaming' : 'Message complete'}
          tone={streaming ? 'info' : 'success'}
        />
        <ActionButton variant="outlined" onClick={() => setStep((step + 1) % 3)}>
          {['Close fence', 'Finish message', 'Restart'][step]}
        </ActionButton>
      </Stack>
      <Markdown
        {...props}
        content={step === 0 ? content : content + '20\n```'}
        streaming={streaming}
        renderCodeBlock={(block, defaultBlock) => (
          <AnnotatedBlock key={block.key} disabled={streaming || block.streaming}>
            <StatusBadge
              sx={{ alignSelf: 'flex-start' }}
              label={block.streaming ? 'Block streaming' : 'Block complete'}
            />
            {defaultBlock}
          </AnnotatedBlock>
        )}
      />
    </Stack>
  );
}

export const StreamingControls: Story = {
  args: { content: '```ts\nconst limit = ' },
  render: (args) => <StreamingExample {...args} />,
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    const button = (name: string) => canvas.getByRole('button', { name });
    await expect(canvas.getByText('Block streaming')).toBeVisible();
    await expect(button('Add note')).toBeDisabled();
    await userEvent.click(button('Close fence'));
    await expect(canvas.getByText('Block complete')).toBeVisible();
    await expect(canvas.getByText('Message streaming')).toBeVisible();
    await expect(button('Add note')).toBeDisabled();
    await userEvent.click(button('Finish message'));
    await expect(canvas.getByText('Message complete')).toBeVisible();
    await expect(button('Add note')).toBeEnabled();
    await userEvent.click(button('Restart'));
    await expect(canvas.getByText('Block streaming')).toBeVisible();
    await checkStoryLayout({ canvasElement });
  }
};
