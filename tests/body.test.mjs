import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBody, buildBodyAsync } from '../src/body.js';
import { request } from './helpers.mjs';

test('buildBodyAsync keeps text-only calls identical to sync buildBody', async () => {
  const spec = { model: 'fixture-model', thinking: false };
  const syncBody = buildBody(request, spec);
  const asyncBody = await buildBodyAsync(request, spec);
  assert.equal(asyncBody, syncBody);
});

test('buildBodyAsync resolves image blobs via readBlob into OpenAI image_url content parts', async () => {
  const bytes = Buffer.from('fake-png-bytes');
  const req = {
    model: 'vision-model',
    input: [{ type: 'message', role: 'user', content: 'Describe this image' }],
  };
  const context = [
    {
      item: { type: 'message', role: 'user', content: 'Describe this image' },
      context: { blobs: [{ handle: 'blob:img-1', mime: 'image/png', fallbackText: '[blob:img-1]' }] },
    },
  ];
  const body = JSON.parse(await buildBodyAsync(
    req,
    { model: 'vision-model', thinking: false },
    { context },
    true,
    {
      readBlob: async (handle) => {
        assert.equal(handle, 'blob:img-1');
        return bytes;
      },
    },
  ));
  assert.deepEqual(body.messages.find((m) => m.role === 'user').content, [
    { type: 'text', text: 'Describe this image' },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } },
  ]);
});

test('buildBodyAsync supports input_image parts and rejects audio/video/file attachments', async () => {
  const imgReq = {
    model: 'vision-model',
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'What is this?' },
          { type: 'input_image', image_url: 'data:image/jpeg;base64,AAAA' },
        ],
      },
    ],
  };
  const body = JSON.parse(await buildBodyAsync(imgReq, { model: 'vision-model', thinking: false }));
  assert.deepEqual(body.messages.find((m) => m.role === 'user').content, [
    { type: 'text', text: 'What is this?' },
    { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } },
  ]);

  for (const mime of ['audio/mpeg', 'video/mp4']) {
    await assert.rejects(() => buildBodyAsync(
      { model: 'vision-model', input: [] },
      { model: 'vision-model', thinking: false },
      {
        context: [{
          item: { type: 'message', role: 'user', content: 'check' },
          context: { blobs: [{ handle: 'blob:bad', mime, fallbackText: '[blob:bad]' }] },
        }],
      },
    ), { kind: 'configuration' });
  }
});
