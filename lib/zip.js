/**
 * A dependency-free ZIP reader/writer for backup archives.
 *
 * Only what the plugin needs: store (0) and deflate (8) entries, UTF-8 file
 * names, CRC-32 verification on read, and entry-name safety checks before any
 * archive path is used to write a file. Archives with more than 65535 entries
 * or zip64 extensions are refused — the plugin's own writer never produces
 * them, and refusing beats half-parsing.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const MAX_ENTRIES = 0xffff;
const MAX_U32 = 0xffffffff;
/** Default cap on total uncompressed bytes produced by one {@link readZip} call. */
export const DEFAULT_ZIP_MAX_BYTES = 512 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

/** Standard ZIP CRC-32. */
export function crc32(data) {
  let c = 0 ^ -1;
  for (let i = 0; i < data.length; i += 1) {
    c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

/** Whether `buf` starts with a local file header signature (`PK\003\004`). */
export function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf.readUInt32LE(0) === LOCAL_SIGNATURE;
}

function dosDateTime(date) {
  let year = date.getFullYear();
  if (year < 1980) year = 1980;
  if (year > 2107) year = 2107;
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * Build a ZIP archive.
 * @param entries - `{ name, data: Buffer, mtime?: Date }[]`; names must be
 *   relative slash-separated paths (see {@link assertSafeEntryName}).
 * @param now - timestamp used for entries without `mtime`.
 */
export function createZip(entries, now = new Date()) {
  if (entries.length > MAX_ENTRIES) {
    throw new Error(`zip archive has too many entries (${entries.length} > ${MAX_ENTRIES})`);
  }
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = assertSafeEntryName(entry.name);
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '');
    if (data.length > MAX_U32) throw new Error(`zip entry is too large: ${name}`);
    const compressed = data.length === 0 ? data : deflateRawSync(data, { level: 6 });
    const useDeflate = compressed.length < data.length;
    const payload = useDeflate ? compressed : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data);
    const { time, date } = dosDateTime(entry.mtime ?? now);
    const flags = 0x0800; // UTF-8 file names

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIGNATURE, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
    if (offset > MAX_U32) throw new Error('zip archive exceeds 4 GB');
  }
  const centralDir = Buffer.concat(centrals);
  if (centralDir.length > MAX_U32) throw new Error('zip archive exceeds 4 GB');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIGNATURE, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, end]);
}

/**
 * Read a ZIP archive into `{ name → { data, mtime } }`. CRC-32 of every entry
 * is verified; corrupt or zip64 archives throw. Decompression is bounded by
 * `maxBytes` (total uncompressed output) so a small archive cannot expand
 * without limit.
 */
export function readZip(buf, { maxBytes = DEFAULT_ZIP_MAX_BYTES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('not a zip archive');
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('invalid zip uncompressed size limit');
  }
  let endAt = -1;
  const lowest = Math.max(0, buf.length - 22 - MAX_ENTRIES);
  for (let i = buf.length - 22; i >= lowest; i -= 1) {
    if (buf.readUInt32LE(i) === END_SIGNATURE) {
      endAt = i;
      break;
    }
  }
  if (endAt < 0) throw new Error('not a zip archive');
  const count = buf.readUInt16LE(endAt + 8);
  const centralSize = buf.readUInt32LE(endAt + 12);
  const centralOffset = buf.readUInt32LE(endAt + 16);
  if (count === MAX_ENTRIES || centralSize === MAX_U32 || centralOffset === MAX_U32) {
    throw new Error('zip64 archives are not supported');
  }
  if (centralOffset + centralSize > buf.length) throw new Error('corrupt zip: central directory out of bounds');
  const entries = new Map();
  let p = centralOffset;
  let totalUncompressed = 0;
  for (let n = 0; n < count; n += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIGNATURE) {
      throw new Error('corrupt zip: bad central directory entry');
    }
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressedSize = buf.readUInt32LE(p + 20);
    const uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLength);
    const remaining = maxBytes - totalUncompressed;
    if (uncompressedSize > remaining) {
      throw new Error(`zip archive exceeds the uncompressed size limit (${maxBytes} bytes) at ${name}`);
    }
    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new Error(`corrupt zip: bad local header for ${name}`);
    }
    const localNameLength = buf.readUInt16LE(localOffset + 26);
    const localExtraLength = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > buf.length) throw new Error(`corrupt zip: truncated entry ${name}`);
    const raw = buf.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: remaining });
      } catch (error) {
        if (error !== null && typeof error === 'object'
          && (error.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|larger than|too large/i.test(String(error.message)))) {
          throw new Error(`zip entry exceeds the uncompressed size limit (${maxBytes} bytes): ${name}`);
        }
        throw new Error(`corrupt zip: cannot inflate ${name}`);
      }
    } else {
      throw new Error(`unsupported zip compression method ${method} in ${name}`);
    }
    if (data.length !== uncompressedSize) throw new Error(`corrupt zip: size mismatch in ${name}`);
    totalUncompressed += data.length;
    if (totalUncompressed > maxBytes) {
      throw new Error(`zip archive exceeds the uncompressed size limit (${maxBytes} bytes) at ${name}`);
    }
    if (crc32(data) !== crc) throw new Error(`corrupt zip: checksum mismatch in ${name}`);
    entries.set(name, { data, mtime: undefined });
    p += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

/**
 * Validate an archive entry name: relative, slash-separated, no `..`, no
 * absolute path or drive letter, no NUL. Returns the normalized name.
 */
export function assertSafeEntryName(name) {
  if (typeof name !== 'string' || name === '') throw new Error('empty zip entry name');
  if (name.includes('\0')) throw new Error('zip entry name contains NUL');
  if (name.startsWith('/') || name.startsWith('\\')) throw new Error(`absolute zip entry name: ${name}`);
  if (/^[a-zA-Z]:/.test(name)) throw new Error(`zip entry name with drive letter: ${name}`);
  const normalized = name.replaceAll('\\', '/');
  const parts = normalized.split('/');
  if (parts.some(part => part === '..')) throw new Error(`unsafe zip entry name: ${name}`);
  if (parts.slice(0, -1).some(part => part === '')) throw new Error(`unsafe zip entry name: ${name}`);
  return normalized;
}
