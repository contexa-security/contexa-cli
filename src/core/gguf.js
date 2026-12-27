'use strict';

// What a GGUF file says about the model in it. The format begins with "GGUF", its version and a list of named values; the names
// and numbers of the model come first, the vocabulary after them.

const fs = require('fs').promises;

const HEAD_BYTES = 1024 * 1024;
const [STRING, ARRAY] = [8, 9];
const READERS = {
  0: [1, 'readUInt8'], 1: [1, 'readInt8'], 2: [2, 'readUInt16LE'], 3: [2, 'readInt16LE'], 4: [4, 'readUInt32LE'], 5: [4, 'readInt32LE'],
  6: [4, 'readFloatLE'], 7: [1, 'readUInt8'], 10: [8, 'readBigUInt64LE'], 11: [8, 'readBigInt64LE'], 12: [8, 'readDoubleLE'],
};

// The values at the beginning of the file by their names, as far as the first megabyte goes; null for a file of another kind.
async function ggufValues(file) {
  const handle = await fs.open(file, 'r');
  let head;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(HEAD_BYTES), 0, HEAD_BYTES, 0);
    head = buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  if (head.length < 24 || head.toString('latin1', 0, 4) !== 'GGUF') return null;
  let at = 8 + 8;
  const number = (type) => {
    const [size, read] = READERS[type];
    const value = head[read](at);
    at += size;
    return typeof value === 'bigint' ? Number(value) : value;
  };
  const text = () => {
    const end = number(10) + at;
    if (end > head.length) throw new RangeError('beyond what was read');
    const value = head.toString('utf8', at, end);
    at = end;
    return value;
  };
  const values = {};
  const read = type => (type === STRING ? text() : number(type));
  try {
    for (let left = number(10); left > 0; left--) {
      const name = text();
      const type = number(4);
      if (type !== ARRAY) {
        values[name] = read(type);
        continue;
      }
      const of = number(4);
      for (let items = number(10); items > 0; items--) read(of);
    }
  } catch {
    // The end of what was read, or a kind of value this does not know: what stands before it is enough.
  }
  return values;
}

module.exports = { ggufValues };
