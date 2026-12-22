/**
 * Zero-dependency Protobuf wire-format decoder and minimal encoder.
 *
 * Designed for resilient, schema-light inspection of Antigravity SQLite blobs:
 * - Supports wire types 0 (varint, 64-bit BigInt safe), 1 (64-bit fixed),
 *   2 (length-delimited), 3/4 (legacy groups skipped safely), and 5 (32-bit fixed).
 * - Never throws on truncated, unknown, or corrupt wire payloads.
 */

const textDecoder = new TextDecoder('utf-8', { fatal: false });
const textEncoder = new TextEncoder();

export const WIRE_TYPES = Object.freeze({
  VARINT: 0,
  FIXED64: 1,
  LENGTH_DELIMITED: 2,
  START_GROUP: 3,
  END_GROUP: 4,
  FIXED32: 5,
});

const MAX_VARINT_SHIFT = 70n;
const MAX_GROUP_DEPTH = 32;

/**
 * Normalize Buffer / Uint8Array / ArrayBufferView / ArrayBuffer to Uint8Array.
 * @param {unknown} input
 * @returns {Uint8Array | null}
 */
function toUint8Array(input) {
  if (input == null) return null;
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  return null;
}

/**
 * Read an unsigned base-128 varint (up to 10 bytes / 64 bits).
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @returns {{ value: bigint, nextPos: number, ok: boolean }}
 */
function readVarintAt(bytes, pos, end) {
  let value = 0n;
  let shift = 0n;
  let cursor = pos;

  while (cursor < end && shift < MAX_VARINT_SHIFT) {
    const byte = bytes[cursor++];
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value: BigInt.asUintN(64, value), nextPos: cursor, ok: true };
    }
    shift += 7n;
  }

  return { value: 0n, nextPos: cursor, ok: false };
}

/**
 * Skip a deprecated wire-type-3 group payload until its matching wire-type-4 tag.
 * @param {Uint8Array} bytes
 * @param {number} pos
 * @param {number} end
 * @param {number} groupField
 * @param {number} depth
 * @returns {{ nextPos: number, ok: boolean }}
 */
function skipGroup(bytes, pos, end, groupField, depth) {
  if (depth > MAX_GROUP_DEPTH) {
    return { nextPos: end, ok: false };
  }

  let cursor = pos;
  while (cursor < end) {
    const tagRes = readVarintAt(bytes, cursor, end);
    if (!tagRes.ok) return { nextPos: end, ok: false };
    cursor = tagRes.nextPos;

    const field = Number(tagRes.value >> 3n);
    const wireType = Number(tagRes.value & 7n);
    if (field <= 0 || !Number.isSafeInteger(field)) {
      return { nextPos: end, ok: false };
    }

    if (wireType === WIRE_TYPES.END_GROUP) {
      if (field === groupField) {
        return { nextPos: cursor, ok: true };
      }
      return { nextPos: end, ok: false };
    }

    if (wireType === WIRE_TYPES.VARINT) {
      const v = readVarintAt(bytes, cursor, end);
      if (!v.ok) return { nextPos: end, ok: false };
      cursor = v.nextPos;
    } else if (wireType === WIRE_TYPES.FIXED64) {
      if (cursor + 8 > end) return { nextPos: end, ok: false };
      cursor += 8;
    } else if (wireType === WIRE_TYPES.LENGTH_DELIMITED) {
      const lenRes = readVarintAt(bytes, cursor, end);
      if (!lenRes.ok) return { nextPos: end, ok: false };
      cursor = lenRes.nextPos;
      if (lenRes.value > BigInt(end - cursor)) return { nextPos: end, ok: false };
      cursor += Number(lenRes.value);
    } else if (wireType === WIRE_TYPES.START_GROUP) {
      const nested = skipGroup(bytes, cursor, end, field, depth + 1);
      if (!nested.ok) return { nextPos: end, ok: false };
      cursor = nested.nextPos;
    } else if (wireType === WIRE_TYPES.FIXED32) {
      if (cursor + 4 > end) return { nextPos: end, ok: false };
      cursor += 4;
    } else {
      return { nextPos: end, ok: false };
    }
  }

  return { nextPos: end, ok: false };
}

/**
 * Decode all top-level wire fields from a Protobuf binary buffer.
 * Truncated or malformed trailing data terminates decoding gracefully without throwing.
 *
 * @param {Uint8Array | Buffer | ArrayBuffer | null | undefined} buf
 * @param {number} [start=0]
 * @param {number} [end]
 * @returns {Array<{ field: number, wireType: number, value: number | Uint8Array, bigValue?: bigint }>}
 */
export function decodeFields(buf, start = 0, end) {
  const bytes = toUint8Array(buf);
  if (!bytes || bytes.length === 0) return [];

  const lo = Math.max(0, start | 0);
  const hi = end === undefined ? bytes.length : Math.min(bytes.length, Math.max(lo, end | 0));
  const fields = [];
  let pos = lo;

  while (pos < hi) {
    const tagRes = readVarintAt(bytes, pos, hi);
    if (!tagRes.ok) break;
    pos = tagRes.nextPos;

    const fieldBig = tagRes.value >> 3n;
    const wireType = Number(tagRes.value & 7n);
    if (fieldBig <= 0n || fieldBig > 0x1fffffffn) break;
    const field = Number(fieldBig);

    if (wireType === WIRE_TYPES.VARINT) {
      const valRes = readVarintAt(bytes, pos, hi);
      if (!valRes.ok) break;
      pos = valRes.nextPos;
      fields.push({
        field,
        wireType: WIRE_TYPES.VARINT,
        value: Number(valRes.value),
        bigValue: valRes.value,
      });
    } else if (wireType === WIRE_TYPES.FIXED64) {
      if (pos + 8 > hi) break;
      fields.push({
        field,
        wireType: WIRE_TYPES.FIXED64,
        value: bytes.subarray(pos, pos + 8),
      });
      pos += 8;
    } else if (wireType === WIRE_TYPES.LENGTH_DELIMITED) {
      const lenRes = readVarintAt(bytes, pos, hi);
      if (!lenRes.ok) break;
      pos = lenRes.nextPos;
      const remaining = BigInt(hi - pos);
      if (lenRes.value > remaining) break;
      const len = Number(lenRes.value);
      fields.push({
        field,
        wireType: WIRE_TYPES.LENGTH_DELIMITED,
        value: bytes.subarray(pos, pos + len),
      });
      pos += len;
    } else if (wireType === WIRE_TYPES.START_GROUP) {
      const groupStart = pos;
      const skipped = skipGroup(bytes, pos, hi, field, 1);
      if (!skipped.ok) break;
      fields.push({
        field,
        wireType: WIRE_TYPES.START_GROUP,
        value: bytes.subarray(groupStart, skipped.nextPos),
      });
      pos = skipped.nextPos;
    } else if (wireType === WIRE_TYPES.FIXED32) {
      if (pos + 4 > hi) break;
      fields.push({
        field,
        wireType: WIRE_TYPES.FIXED32,
        value: bytes.subarray(pos, pos + 4),
      });
      pos += 4;
    } else {
      // Unexpected END_GROUP (4) or invalid wire types (6, 7)
      break;
    }
  }

  return fields;
}

/**
 * Return the last matching field entry for a field number (Protobuf last-one-wins semantics).
 * @param {Array<{ field: number, wireType: number, value: unknown, bigValue?: bigint }>} fields
 * @param {number} num
 */
export function getField(fields, num) {
  if (!Array.isArray(fields)) return undefined;
  for (let i = fields.length - 1; i >= 0; i--) {
    if (fields[i].field === num) return fields[i];
  }
  return undefined;
}

/**
 * Return all matching field entries for a field number in wire order.
 * @param {Array<{ field: number, wireType: number, value: unknown, bigValue?: bigint }>} fields
 * @param {number} num
 */
export function getFields(fields, num) {
  if (!Array.isArray(fields)) return [];
  const matches = [];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].field === num) matches.push(fields[i]);
  }
  return matches;
}

/**
 * Extract a varint field as a JS number, returning `fallback` if not present.
 * @template T
 * @param {Array} fields
 * @param {number} num
 * @param {T} [fallback=0]
 * @returns {number | T}
 */
export function getVarint(fields, num, fallback = 0) {
  if (!Array.isArray(fields)) return fallback;
  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.field === num && f.wireType === WIRE_TYPES.VARINT) {
      return /** @type {number} */ (f.value);
    }
  }
  return fallback;
}

/**
 * Extract a varint field as an exact 64-bit unsigned BigInt, returning `fallback` if absent.
 * @template T
 * @param {Array} fields
 * @param {number} num
 * @param {T} [fallback=0n]
 * @returns {bigint | T}
 */
export function getBigVarint(fields, num, fallback = 0n) {
  if (!Array.isArray(fields)) return fallback;
  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.field === num && f.wireType === WIRE_TYPES.VARINT) {
      return f.bigValue ?? BigInt(/** @type {number} */ (f.value));
    }
  }
  return fallback;
}

/**
 * Extract a length-delimited field as a UTF-8 string, returning `fallback` if absent.
 * @template T
 * @param {Array} fields
 * @param {number} num
 * @param {T} [fallback='']
 * @returns {string | T}
 */
export function getString(fields, num, fallback = '') {
  if (!Array.isArray(fields)) return fallback;
  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.field === num && f.wireType === WIRE_TYPES.LENGTH_DELIMITED) {
      return textDecoder.decode(/** @type {Uint8Array} */ (f.value));
    }
  }
  return fallback;
}

/**
 * Extract a length-delimited field as a Uint8Array, returning `null` if absent.
 * @param {Array} fields
 * @param {number} num
 * @returns {Uint8Array | null}
 */
export function getBytes(fields, num) {
  if (!Array.isArray(fields)) return null;
  for (let i = fields.length - 1; i >= 0; i--) {
    const f = fields[i];
    if (f.field === num && f.wireType === WIRE_TYPES.LENGTH_DELIMITED) {
      return /** @type {Uint8Array} */ (f.value);
    }
  }
  return null;
}

/**
 * Extract repeated varint values from both packed (wire type 2) and unpacked (wire type 0) encodings.
 * @param {Array} fields
 * @param {number} num
 * @returns {number[]}
 */
export function getPackedVarints(fields, num) {
  if (!Array.isArray(fields)) return [];
  const values = [];

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.field !== num) continue;

    if (f.wireType === WIRE_TYPES.VARINT) {
      values.push(/** @type {number} */ (f.value));
    } else if (f.wireType === WIRE_TYPES.LENGTH_DELIMITED) {
      const bytes = /** @type {Uint8Array} */ (f.value);
      let pos = 0;
      while (pos < bytes.length) {
        const res = readVarintAt(bytes, pos, bytes.length);
        if (!res.ok) break;
        values.push(Number(res.value));
        pos = res.nextPos;
      }
    }
  }

  return values;
}

/**
 * Decode a `google.protobuf.Timestamp` message (`f1: seconds`, `f2: nanos`) into milliseconds.
 * @param {Uint8Array | Buffer | ArrayBuffer | null | undefined} buf
 * @returns {number | null}
 */
export function decodeTimestampMs(buf) {
  const bytes = toUint8Array(buf);
  if (!bytes || bytes.length === 0) return null;

  const fields = decodeFields(bytes);
  if (fields.length === 0) return null;

  const secBig = getBigVarint(fields, 1, null);
  const nanosBig = getBigVarint(fields, 2, null);
  if (secBig === null && nanosBig === null) return null;

  const seconds = secBig !== null ? BigInt.asIntN(64, secBig) : 0n;
  const nanos = nanosBig !== null ? BigInt.asIntN(64, nanosBig) : 0n;
  return Number(seconds) * 1000 + Number(nanos) / 1e6;
}

/**
 * Decode a `google.protobuf.Duration` message (`f1: seconds`, `f2: nanos`) into milliseconds.
 * @param {Uint8Array | Buffer | ArrayBuffer | null | undefined} buf
 * @returns {number | null}
 */
export function decodeDurationMs(buf) {
  return decodeTimestampMs(buf);
}

/**
 * Decode a repeated `map<string, string>` field (each entry submessage has `f1: key`, `f2: value`).
 * @param {Array} fields
 * @param {number} num
 * @returns {Record<string, string>}
 */
export function decodeStringMap(fields, num) {
  const map = {};
  if (!Array.isArray(fields)) return map;

  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.field !== num || f.wireType !== WIRE_TYPES.LENGTH_DELIMITED) continue;
    const entryFields = decodeFields(/** @type {Uint8Array} */ (f.value));
    const key = getString(entryFields, 1, null);
    if (key === null) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    map[key] = getString(entryFields, 2, '');
  }

  return map;
}

/**
 * Encode an integer or BigInt as a Protobuf base-128 varint (64-bit two's complement for negatives).
 * @param {number | bigint} value
 * @returns {Uint8Array}
 */
export function encodeVarint(value) {
  let v;
  if (typeof value === 'bigint') {
    v = BigInt.asUintN(64, value);
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    v = BigInt.asUintN(64, BigInt(Math.trunc(value)));
  } else {
    throw new RangeError(`Cannot encode non-finite value as varint: ${String(value)}`);
  }

  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return new Uint8Array(bytes);
}

/**
 * Encode a Protobuf field tag `(fieldNum << 3) | wireType`.
 * @param {number} fieldNum
 * @param {number} wireType
 * @returns {Uint8Array}
 */
export function encodeTag(fieldNum, wireType) {
  if (!Number.isInteger(fieldNum) || fieldNum <= 0) {
    throw new RangeError(`Invalid protobuf field number: ${String(fieldNum)}`);
  }
  if (!Number.isInteger(wireType) || wireType < 0 || wireType > 7) {
    throw new RangeError(`Invalid protobuf wire type: ${String(wireType)}`);
  }
  return encodeVarint((BigInt(fieldNum) << 3n) | BigInt(wireType));
}

/**
 * Encode a varint field (wire type 0).
 * @param {number} fieldNum
 * @param {number | bigint} value
 * @returns {Uint8Array}
 */
export function encodeVarintField(fieldNum, value) {
  return concatBytes(encodeTag(fieldNum, WIRE_TYPES.VARINT), encodeVarint(value));
}

/**
 * Encode a length-delimited bytes/submessage field (wire type 2).
 * @param {number} fieldNum
 * @param {Uint8Array | Buffer | ArrayBuffer} bytes
 * @returns {Uint8Array}
 */
export function encodeBytesField(fieldNum, bytes) {
  const payload = toUint8Array(bytes) ?? new Uint8Array(0);
  return concatBytes(
    encodeTag(fieldNum, WIRE_TYPES.LENGTH_DELIMITED),
    encodeVarint(payload.length),
    payload,
  );
}

/**
 * Encode a UTF-8 string field (wire type 2).
 * @param {number} fieldNum
 * @param {string} str
 * @returns {Uint8Array}
 */
export function encodeStringField(fieldNum, str) {
  const encoded = textEncoder.encode(String(str ?? ''));
  return encodeBytesField(fieldNum, encoded);
}

/**
 * Concatenate multiple Uint8Array / Buffer chunks (accepts rest args or a single nested array).
 * @param {...(Uint8Array | Buffer | ArrayBuffer | Array<Uint8Array | Buffer | ArrayBuffer | null | undefined> | null | undefined)} chunks
 * @returns {Uint8Array}
 */
export function concatBytes(...chunks) {
  /** @type {Uint8Array[]} */
  const flat = [];
  let total = 0;

  for (const chunk of chunks) {
    if (chunk == null) continue;
    if (Array.isArray(chunk)) {
      for (const item of chunk) {
        const u8 = toUint8Array(item);
        if (u8 && u8.length > 0) {
          flat.push(u8);
          total += u8.length;
        }
      }
    } else {
      const u8 = toUint8Array(chunk);
      if (u8 && u8.length > 0) {
        flat.push(u8);
        total += u8.length;
      }
    }
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of flat) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
