import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { imageFormat } from '../src/adapters/image-format';

test('recognizes supported image signatures and rejects other bytes', () => {
  assert.equal(imageFormat(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'webp');
  assert.equal(imageFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'png');
  assert.equal(imageFormat(Uint8Array.from([0xff, 0xd8, 0xff])), 'jpg');
  assert.equal(imageFormat(Uint8Array.from([0x52, 0x49, 0x46, 0x46])), undefined);
  assert.equal(imageFormat(new TextEncoder().encode('<svg></svg>')), undefined);
});
