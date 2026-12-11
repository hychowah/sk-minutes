import { expect, mock, test } from 'bun:test';

// The model's server and <audio> element, stubbed: the upload fails while `fail` is set. bun test runs every file in
// one process, so these stubs also replace ./api and ./player for any other test file.
let fail = false;
const sent: boolean[] = [];
mock.module('./player', () => ({}));
mock.module('./api', () => ({
  list: async () => ({ meetings: [], claude: true }),
  upload: async (_file: File, _language: string, claude: boolean) => {
    sent.push(claude);
    if (fail) throw new Error('Upload failed.');
    return 'standup';
  },
}));
const model = await import('./model');

test('the Claude box is kept for a retry after a failed upload and cleared after one that went through', async () => {
  await model.start();
  const recording = new File(['x'], 'standup.mp3');
  model.setClaude(true);

  fail = true;
  await model.upload(recording);
  expect(model.getState().upload.claude).toBe(true);

  fail = false;
  await model.upload(recording);
  expect(model.getState().upload.claude).toBe(false);
  expect(sent).toEqual([true, true]);
});
