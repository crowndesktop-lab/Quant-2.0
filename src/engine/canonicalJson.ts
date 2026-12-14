import crypto from 'crypto';

export class CanonicalJsonError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CanonicalJsonError';
    this.code = code;
  }
}

export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Strict RFC 8259 recursive-descent JSON parser that:
 * - Rejects BOM, trailing tokens, lone UTF-16 surrogates, invalid escapes/numbers
 * - Allocates every JSON object via Object.create(null) + Object.defineProperty
 *   (immune to __proto__, constructor, prototype pollution)
 * - Rejects duplicate object keys including Unicode-escape aliases (e.g. "\u0061" vs "a")
 */
export function parseStrictJsonNoDuplicateKeys(raw: string): unknown {
  if (typeof raw !== 'string') {
    throw new CanonicalJsonError('INVALID_JSON_INPUT', 'Input must be a UTF-8 JSON string.');
  }
  if (raw.length === 0) {
    throw new CanonicalJsonError('INVALID_JSON_SYNTAX', 'Empty JSON input.');
  }
  if (raw.charCodeAt(0) === 0xfeff) {
    throw new CanonicalJsonError('JSON_BOM_FORBIDDEN', 'UTF-8 BOM is forbidden in strict JSON.');
  }

  let pos = 0;
  const len = raw.length;
  const MAX_DEPTH = 256;

  function skipWs(): void {
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos++;
      } else {
        break;
      }
    }
  }

  function parseString(): string {
    if (raw.charCodeAt(pos) !== 0x22) {
      throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected '"' at offset ${pos}.`);
    }
    pos++;
    let out = '';
    while (pos < len) {
      const ch = raw.charCodeAt(pos);
      if (ch === 0x22) {
        pos++;
        if (hasLoneSurrogate(out)) {
          throw new CanonicalJsonError(
            'LONE_SURROGATE_FORBIDDEN',
            'Lone UTF-16 surrogate detected in JSON string.'
          );
        }
        return out;
      }
      if (ch < 0x20) {
        throw new CanonicalJsonError(
          'INVALID_JSON_SYNTAX',
          `Unescaped control character 0x${ch.toString(16)} at offset ${pos}.`
        );
      }
      if (ch === 0x5c) {
        pos++;
        if (pos >= len) {
          throw new CanonicalJsonError('INVALID_JSON_SYNTAX', 'Unterminated escape sequence.');
        }
        const esc = raw.charCodeAt(pos++);
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x62: out += '\b'; break;
          case 0x66: out += '\f'; break;
          case 0x6e: out += '\n'; break;
          case 0x72: out += '\r'; break;
          case 0x74: out += '\t'; break;
          case 0x75: {
            if (pos + 4 > len) {
              throw new CanonicalJsonError('INVALID_JSON_SYNTAX', 'Incomplete \\uXXXX escape.');
            }
            const hex = raw.slice(pos, pos + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
              throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Invalid hex escape \\u${hex}.`);
            }
            const codeUnit = parseInt(hex, 16);
            pos += 4;
            out += String.fromCharCode(codeUnit);
            break;
          }
          default:
            throw new CanonicalJsonError(
              'INVALID_JSON_SYNTAX',
              `Invalid escape character '\\${String.fromCharCode(esc)}' at offset ${pos - 1}.`
            );
        }
      } else {
        out += raw[pos++];
      }
    }
    throw new CanonicalJsonError('INVALID_JSON_SYNTAX', 'Unterminated JSON string.');
  }

  function parseNumber(): number {
    const start = pos;
    if (raw.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) {
      throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Invalid number at offset ${start}.`);
    }
    if (raw.charCodeAt(pos) === 0x30) {
      pos++;
      if (pos < len) {
        const next = raw.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) {
          throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Leading zero in number at offset ${start}.`);
        }
      }
    } else if (raw.charCodeAt(pos) >= 0x31 && raw.charCodeAt(pos) <= 0x39) {
      pos++;
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) pos++;
    } else {
      throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Invalid number digit at offset ${pos}.`);
    }

    if (pos < len && raw.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len || raw.charCodeAt(pos) < 0x30 || raw.charCodeAt(pos) > 0x39) {
        throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected fractional digit at offset ${pos}.`);
      }
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) pos++;
    }

    if (pos < len && (raw.charCodeAt(pos) === 0x65 || raw.charCodeAt(pos) === 0x45)) {
      pos++;
      if (pos < len && (raw.charCodeAt(pos) === 0x2b || raw.charCodeAt(pos) === 0x2d)) pos++;
      if (pos >= len || raw.charCodeAt(pos) < 0x30 || raw.charCodeAt(pos) > 0x39) {
        throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected exponent digit at offset ${pos}.`);
      }
      while (pos < len && raw.charCodeAt(pos) >= 0x30 && raw.charCodeAt(pos) <= 0x39) pos++;
    }

    const slice = raw.slice(start, pos);
    const num = Number(slice);
    if (!Number.isFinite(num)) {
      throw new CanonicalJsonError('NON_FINITE_NUMBER', `Number overflow or non-finite value '${slice}'.`);
    }
    return Object.is(num, -0) ? 0 : num;
  }

  function parseObject(depth: number): Record<string, unknown> {
    if (depth > MAX_DEPTH) {
      throw new CanonicalJsonError('MAX_JSON_DEPTH_EXCEEDED', 'Maximum JSON nesting depth exceeded.');
    }
    pos++; // skip '{'
    skipWs();
    const obj: Record<string, unknown> = Object.create(null);
    const seen = new Set<string>();

    if (pos < len && raw.charCodeAt(pos) === 0x7d) {
      pos++;
      return obj;
    }

    while (true) {
      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x22) {
        throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected object key string at offset ${pos}.`);
      }
      const key = parseString();
      if (seen.has(key)) {
        throw new CanonicalJsonError(
          'DUPLICATE_JSON_KEY',
          `Duplicate JSON object key detected: ${JSON.stringify(key)}`
        );
      }
      seen.add(key);

      skipWs();
      if (pos >= len || raw.charCodeAt(pos) !== 0x3a) {
        throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected ':' after key at offset ${pos}.`);
      }
      pos++;
      const val = parseValue(depth + 1);
      Object.defineProperty(obj, key, {
        value: val,
        writable: true,
        enumerable: true,
        configurable: true,
      });

      skipWs();
      if (pos >= len) {
        throw new CanonicalJsonError('INVALID_JSON_SYNTAX', 'Unterminated JSON object.');
      }
      const ch = raw.charCodeAt(pos);
      if (ch === 0x7d) {
        pos++;
        return obj;
      }
      if (ch === 0x2c) {
        pos++;
        continue;
      }
      throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected ',' or '}' at offset ${pos}.`);
    }
  }

  function parseArray(depth: number): unknown[] {
    if (depth > MAX_DEPTH) {
      throw new CanonicalJsonError('MAX_JSON_DEPTH_EXCEEDED', 'Maximum JSON nesting depth exceeded.');
    }
    pos++; // skip '['
    skipWs();
    const arr: unknown[] = [];

    if (pos < len && raw.charCodeAt(pos) === 0x5d) {
      pos++;
      return arr;
    }

    while (true) {
      arr.push(parseValue(depth + 1));
      skipWs();
      if (pos >= len) {
        throw new CanonicalJsonError('INVALID_JSON_SYNTAX', 'Unterminated JSON array.');
      }
      const ch = raw.charCodeAt(pos);
      if (ch === 0x5d) {
        pos++;
        return arr;
      }
      if (ch === 0x2c) {
        pos++;
        continue;
      }
      throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Expected ',' or ']' at offset ${pos}.`);
    }
  }

  function parseValue(depth: number): unknown {
    skipWs();
    if (pos >= len) {
      throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Unexpected end of JSON input at offset ${pos}.`);
    }
    const ch = raw.charCodeAt(pos);
    if (ch === 0x7b) return parseObject(depth);
    if (ch === 0x5b) return parseArray(depth);
    if (ch === 0x22) return parseString();
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) return parseNumber();
    if (raw.startsWith('true', pos)) {
      pos += 4;
      return true;
    }
    if (raw.startsWith('false', pos)) {
      pos += 5;
      return false;
    }
    if (raw.startsWith('null', pos)) {
      pos += 4;
      return null;
    }
    throw new CanonicalJsonError('INVALID_JSON_SYNTAX', `Unexpected token at offset ${pos}.`);
  }

  const result = parseValue(0);
  skipWs();
  if (pos !== len) {
    throw new CanonicalJsonError('TRAILING_JSON_DATA', `Unexpected trailing token at offset ${pos}.`);
  }
  return result;
}

function serializeJcsString(str: string): string {
  if (hasLoneSurrogate(str)) {
    throw new CanonicalJsonError(
      'LONE_SURROGATE_FORBIDDEN',
      'Lone UTF-16 surrogate is forbidden in RFC 8785 canonical JSON.'
    );
  }
  return JSON.stringify(str);
}

function serializeJcsNumber(num: number): string {
  if (!Number.isFinite(num)) {
    throw new CanonicalJsonError(
      'NON_FINITE_NUMBER',
      `Non-finite number (${String(num)}) cannot be serialized in RFC 8785 JCS.`
    );
  }
  if (Object.is(num, -0) || num === 0) {
    return '0';
  }
  return JSON.stringify(num);
}

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) serializer with strict runtime invariants:
 * - UTF-16 code-unit key ordering (never localeCompare)
 * - Shortest ES2015+ IEEE 754 number formatting (-0 -> 0)
 * - Rejects non-plain objects, accessors, non-enumerable own properties, symbol keys,
 *   custom toJSON, undefined, NaN, Infinity, sparse arrays, lone surrogates, and cycles
 */
export function canonicalizeJcs(value: unknown): string {
  const activeStack = new Set<object>();

  function encode(v: unknown): string {
    if (v === null) return 'null';
    const t = typeof v;
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'number') return serializeJcsNumber(v as number);
    if (t === 'string') return serializeJcsString(v as string);
    if (t === 'undefined') {
      throw new CanonicalJsonError('UNDEFINED_FORBIDDEN', 'undefined is forbidden in canonical JSON.');
    }
    if (t === 'bigint' || t === 'function' || t === 'symbol') {
      throw new CanonicalJsonError('UNSUPPORTED_TYPE', `Type '${t}' is forbidden in canonical JSON.`);
    }

    const obj = v as object;
    if (activeStack.has(obj)) {
      throw new CanonicalJsonError('CIRCULAR_STRUCTURE', 'Circular object reference detected.');
    }
    activeStack.add(obj);

    try {
      if (Array.isArray(obj)) {
        if (Object.getOwnPropertySymbols(obj).length > 0) {
          throw new CanonicalJsonError('SYMBOL_KEY_FORBIDDEN', 'Symbol properties on arrays are forbidden.');
        }
        const ownNames = Object.getOwnPropertyNames(obj);
        for (const name of ownNames) {
          if (name === 'length') continue;
          const idx = Number(name);
          if (!Number.isInteger(idx) || idx < 0 || idx >= obj.length || String(idx) !== name) {
            throw new CanonicalJsonError(
              'NON_INDEX_ARRAY_PROPERTY',
              `Extra array property '${name}' is forbidden in canonical JSON.`
            );
          }
          const desc = Object.getOwnPropertyDescriptor(obj, name);
          if (!desc || !desc.enumerable || desc.get || desc.set) {
            throw new CanonicalJsonError(
              'INVALID_ARRAY_DESCRIPTOR',
              `Array index ${name} must be an enumerable data property.`
            );
          }
        }
        const parts: string[] = [];
        for (let i = 0; i < obj.length; i++) {
          if (!Object.prototype.hasOwnProperty.call(obj, i)) {
            throw new CanonicalJsonError('SPARSE_ARRAY_FORBIDDEN', `Sparse array hole at index ${i}.`);
          }
          parts.push(encode(obj[i]));
        }
        return `[${parts.join(',')}]`;
      }

      const proto = Object.getPrototypeOf(obj);
      if (proto !== null && proto !== Object.prototype) {
        throw new CanonicalJsonError(
          'NON_PLAIN_OBJECT_FORBIDDEN',
          'Only plain objects (Object.prototype or null prototype) are permitted in canonical JSON.'
        );
      }

      if (Object.getOwnPropertySymbols(obj).length > 0) {
        throw new CanonicalJsonError('SYMBOL_KEY_FORBIDDEN', 'Symbol keys are forbidden in canonical JSON.');
      }

      const allOwnKeys = Object.getOwnPropertyNames(obj);
      for (const key of allOwnKeys) {
        const desc = Object.getOwnPropertyDescriptor(obj, key);
        if (!desc) continue;
        if (desc.get || desc.set) {
          throw new CanonicalJsonError(
            'ACCESSOR_PROPERTY_FORBIDDEN',
            `Accessor property '${key}' is forbidden in canonical JSON.`
          );
        }
        if (!desc.enumerable) {
          throw new CanonicalJsonError(
            'NON_ENUMERABLE_PROPERTY_FORBIDDEN',
            `Non-enumerable own property '${key}' is forbidden in canonical JSON.`
          );
        }
        if (key === 'toJSON' && typeof desc.value === 'function') {
          throw new CanonicalJsonError(
            'CUSTOM_TOJSON_FORBIDDEN',
            'Custom toJSON method is forbidden in canonical JSON.'
          );
        }
      }

      // Strict UTF-16 code unit ordering per RFC 8785 Section 3.2.3
      allOwnKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      const entries: string[] = [];
      for (const key of allOwnKeys) {
        const val = (obj as Record<string, unknown>)[key];
        entries.push(`${serializeJcsString(key)}:${encode(val)}`);
      }
      return `{${entries.join(',')}}`;
    } finally {
      activeStack.delete(obj);
    }
  }

  return encode(value);
}

export function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function canonicalSha256Hex(value: unknown): string {
  return sha256Hex(Buffer.from(canonicalizeJcs(value), 'utf8'));
}
