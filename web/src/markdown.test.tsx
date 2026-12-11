import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from './markdown';

test('summaries render the Markdown they use, as text only', () => {
  const text = [
    '# Title',
    'A **bold** and *italic* line',
    'kept with the next. SPEAKER_00 * stays * <b>plain</b>',
    '',
    '- one',
    '+ two',
    '3. three',
    '4) four',
  ].join('\n');
  expect(renderToStaticMarkup(<Markdown text={text} />)).toBe(
    '<h3>Title</h3>' +
      '<p>A <strong>bold</strong> and <em>italic</em> line\nkept with the next. SPEAKER_00 * stays * &lt;b&gt;plain&lt;/b&gt;</p>' +
      '<ul><li>one</li><li>two</li></ul>' +
      '<ol start="3"><li>three</li><li>four</li></ol>',
  );
});
