const assert = require('node:assert/strict');
const test = require('node:test');

const { inspectBackgroundImage } = require('./launcher-background.cjs');

function pngHeader(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function jpegHeader(width, height) {
  const bytes = Buffer.alloc(23);
  bytes.set([0xff, 0xd8, 0xff, 0xc0]);
  bytes.writeUInt16BE(17, 4);
  bytes[6] = 8;
  bytes.writeUInt16BE(height, 7);
  bytes.writeUInt16BE(width, 9);
  return bytes;
}

function webpHeader(width, height) {
  const bytes = Buffer.alloc(30);
  bytes.write('RIFF', 0, 'ascii');
  bytes.write('WEBP', 8, 'ascii');
  bytes.write('VP8X', 12, 'ascii');
  bytes.writeUIntLE(width - 1, 24, 3);
  bytes.writeUIntLE(height - 1, 27, 3);
  return bytes;
}

test('background inspection accepts supported raster image types and validates dimensions', () => {
  assert.deepEqual(inspectBackgroundImage('wall.png', pngHeader(1920, 1080)), {
    mime: 'image/png',
    filename: 'launcher-background.png',
    extension: '.png',
    width: 1920,
    height: 1080,
  });
  assert.deepEqual(inspectBackgroundImage('wall.jpg', jpegHeader(1280, 720)), {
    mime: 'image/jpeg',
    filename: 'launcher-background.jpg',
    extension: '.jpg',
    width: 1280,
    height: 720,
  });
  assert.deepEqual(inspectBackgroundImage('wall.webp', webpHeader(1920, 1080)), {
    mime: 'image/webp',
    filename: 'launcher-background.webp',
    extension: '.webp',
    width: 1920,
    height: 1080,
  });
  assert.throws(() => inspectBackgroundImage('wall.gif', pngHeader(64, 64)), /PNG, JPG, JPEG, or WEBP/);
  assert.throws(() => inspectBackgroundImage('wall.png', pngHeader(9000, 100)), /safely sized image/);
  assert.throws(() => inspectBackgroundImage('wall.png', Buffer.from('not a png')), /valid files/);
});
