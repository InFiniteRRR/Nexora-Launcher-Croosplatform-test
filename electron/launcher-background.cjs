const path = require('node:path');

const IMAGE_TYPES = {
  '.png': { mime: 'image/png', filename: 'launcher-background.png' },
  '.jpg': { mime: 'image/jpeg', filename: 'launcher-background.jpg' },
  '.jpeg': { mime: 'image/jpeg', filename: 'launcher-background.jpeg' },
  '.webp': { mime: 'image/webp', filename: 'launcher-background.webp' },
};

function jpegDimensions(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  const frameMarkers = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset];
    offset += 1;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) return undefined;
    const segmentLength = bytes.readUInt16BE(offset);
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return undefined;
    if (frameMarkers.has(marker) && segmentLength >= 7) {
      return { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += segmentLength;
  }
  return undefined;
}

function webpDimensions(bytes) {
  if (bytes.length < 30 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.toString('ascii', 8, 12) !== 'WEBP') return undefined;
  const chunk = bytes.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    return {
      width: 1 + bytes.readUIntLE(24, 3),
      height: 1 + bytes.readUIntLE(27, 3),
    };
  }
  if (chunk === 'VP8L' && bytes[20] === 0x2f) {
    return {
      width: 1 + bytes[21] + ((bytes[22] & 0x3f) << 8),
      height: 1 + ((bytes[22] & 0xc0) >> 6) + (bytes[23] << 2) + ((bytes[24] & 0x0f) << 10),
    };
  }
  if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return {
      width: bytes.readUInt16LE(26) & 0x3fff,
      height: bytes.readUInt16LE(28) & 0x3fff,
    };
  }
  return undefined;
}

function inspectBackgroundImage(filename, bytes) {
  const extension = path.extname(filename).toLowerCase();
  const type = IMAGE_TYPES[extension];
  if (!type) throw new Error('Choose a PNG, JPG, JPEG, or WEBP background image.');
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > 10 * 1024 * 1024) {
    throw new Error('Background images must be valid files no larger than 10 MB.');
  }

  let dimensions;
  if (extension === '.png') {
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (bytes.length >= 24 && bytes.subarray(0, 8).equals(signature) && bytes.toString('ascii', 12, 16) === 'IHDR') {
      dimensions = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
  } else if (extension === '.jpg' || extension === '.jpeg') {
    dimensions = jpegDimensions(bytes);
  } else {
    dimensions = webpDimensions(bytes);
  }
  if (!dimensions || !Number.isSafeInteger(dimensions.width) || !Number.isSafeInteger(dimensions.height) ||
    dimensions.width < 1 || dimensions.height < 1 || dimensions.width > 8192 || dimensions.height > 8192 ||
    dimensions.width * dimensions.height > 50_000_000) {
    throw new Error('The selected background is not a supported or safely sized image.');
  }
  return { ...type, extension, ...dimensions };
}

module.exports = { inspectBackgroundImage };
