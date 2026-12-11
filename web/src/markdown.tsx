// Markdown for the summary, as far as summaries use it: # to ###### headings (shown one size down, to fit the panel),
// flat - * + bullet and 1. 1) numbered lists, paragraphs that keep their line breaks, **bold**, and *italic* with no
// space inside the asterisks. Underscores are never markup, so SPEAKER_00 stays whole; everything else is plain text.
// Builds elements from text only, never HTML.

import type { ReactNode } from 'react';

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: string[] }
  | { kind: 'paragraph'; lines: string[] };

export function Markdown({ text }: { text: string }) {
  return blocks(text).map((block, index) => {
    if (block.kind === 'heading') {
      const Heading = `h${Math.min(block.level + 2, 5)}` as 'h3' | 'h4' | 'h5';
      return <Heading key={index}>{inline(block.text)}</Heading>;
    }
    if (block.kind === 'paragraph')
      return <p key={index}>{block.lines.map((line, at) => [at ? '\n' : '', ...inline(line)])}</p>;
    const items = block.items.map((item, at) => <li key={at}>{inline(item)}</li>);
    if (!block.ordered) return <ul key={index}>{items}</ul>;
    return (
      <ol key={index} start={block.start === 1 ? undefined : block.start}>
        {items}
      </ol>
    );
  });
}

function blocks(text: string): Block[] {
  const result: Block[] = [];
  let open: Block | null = null; // The list or paragraph the next line may continue.
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const item = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/);
    if (!line.trim()) {
      open = null;
    } else if (heading) {
      result.push({ kind: 'heading', level: heading[1].length, text: heading[2] });
      open = null;
    } else if (item) {
      const ordered = !item[1];
      if (open?.kind !== 'list' || open.ordered !== ordered) {
        open = { kind: 'list', ordered, start: Number(item[2] || 1), items: [] };
        result.push(open);
      }
      open.items.push(item[3]);
    } else if (open?.kind === 'paragraph') {
      open.lines.push(line);
    } else {
      open = { kind: 'paragraph', lines: [line] };
      result.push(open);
    }
  }
  return result;
}

function inline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|\*[^\s*](?:[^*]*[^\s*])?\*)/).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    return <em key={index}>{part.slice(1, -1)}</em>;
  });
}
