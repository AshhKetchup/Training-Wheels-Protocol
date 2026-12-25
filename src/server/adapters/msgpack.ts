import net from "node:net";

export class MsgpackExt {
  constructor(
    public readonly type: number,
    public readonly data: Uint8Array,
  ) {}
}

export type MsgpackValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | MsgpackExt
  | readonly MsgpackValue[]
  | { readonly [key: string]: MsgpackValue };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function pushUint16(out: number[], value: number): void {
  out.push((value >>> 8) & 0xff, value & 0xff);
}

function pushUint32(out: number[], value: number): void {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

function encodeInto(value: unknown, out: number[]): void {
  if (value === null || value === undefined) {
    out.push(0xc0);
    return;
  }
  if (typeof value === "boolean") {
    out.push(value ? 0xc3 : 0xc2);
    return;
  }
  if (typeof value === "number") {
    if (Number.isInteger(value)) {
      if (value >= 0) {
        if (value <= 0x7f) {
          out.push(value);
        } else if (value <= 0xff) {
          out.push(0xcc, value);
        } else if (value <= 0xffff) {
          out.push(0xcd);
          pushUint16(out, value);
        } else if (value <= 0xffffffff) {
          out.push(0xce);
          pushUint32(out, value);
        } else {
          const buf = new ArrayBuffer(8);
          new DataView(buf).setBigUint64(0, BigInt(value), false);
          out.push(0xcf, ...new Uint8Array(buf));
        }
        return;
      }
      if (value >= -32) {
        out.push(value & 0xff);
      } else if (value >= -128) {
        out.push(0xd0, value & 0xff);
      } else if (value >= -32768) {
        out.push(0xd1);
        pushUint16(out, value & 0xffff);
      } else if (value >= -2147483648) {
        out.push(0xd2);
        pushUint32(out, value >>> 0);
      } else {
        const buf = new ArrayBuffer(8);
        new DataView(buf).setBigInt64(0, BigInt(value), false);
        out.push(0xd3, ...new Uint8Array(buf));
      }
      return;
    }
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, value, false);
    out.push(0xcb, ...new Uint8Array(buf));
    return;
  }
  if (typeof value === "string") {
    const bytes = encoder.encode(value);
    const len = bytes.length;
    if (len <= 31) {
      out.push(0xa0 | len);
    } else if (len <= 0xff) {
      out.push(0xd9, len);
    } else if (len <= 0xffff) {
      out.push(0xda);
      pushUint16(out, len);
    } else {
      out.push(0xdb);
      pushUint32(out, len);
    }
    for (let i = 0; i < len; i += 1) out.push(bytes[i]!);
    return;
  }
  if (value instanceof Uint8Array) {
    const len = value.length;
    if (len <= 0xff) {
      out.push(0xc4, len);
    } else if (len <= 0xffff) {
      out.push(0xc5);
      pushUint16(out, len);
    } else {
      out.push(0xc6);
      pushUint32(out, len);
    }
    for (let i = 0; i < len; i += 1) out.push(value[i]!);
    return;
  }
  if (value instanceof MsgpackExt) {
    const len = value.data.length;
    const typeByte = value.type & 0xff;
    if (len === 1) out.push(0xd4, typeByte);
    else if (len === 2) out.push(0xd5, typeByte);
    else if (len === 4) out.push(0xd6, typeByte);
    else if (len === 8) out.push(0xd7, typeByte);
    else if (len === 16) out.push(0xd8, typeByte);
    else if (len <= 0xff) out.push(0xc7, len, typeByte);
    else if (len <= 0xffff) {
      out.push(0xc8);
      pushUint16(out, len);
      out.push(typeByte);
    } else {
      out.push(0xc9);
      pushUint32(out, len);
      out.push(typeByte);
    }
    for (let i = 0; i < len; i += 1) out.push(value.data[i]!);
    return;
  }
  if (Array.isArray(value)) {
    const len = value.length;
    if (len <= 15) {
      out.push(0x90 | len);
    } else if (len <= 0xffff) {
      out.push(0xdc);
      pushUint16(out, len);
    } else {
      out.push(0xdd);
      pushUint32(out, len);
    }
    for (let i = 0; i < len; i += 1) encodeInto(value[i], out);
    return;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    );
    const len = entries.length;
    if (len <= 15) {
      out.push(0x80 | len);
    } else if (len <= 0xffff) {
      out.push(0xde);
      pushUint16(out, len);
    } else {
      out.push(0xdf);
      pushUint32(out, len);
    }
    for (const [k, v] of entries) {
      encodeInto(k, out);
      encodeInto(v, out);
    }
    return;
  }
  throw new Error(`Unsupported msgpack value type: ${typeof value}`);
}

export function encodeMsgpack(value: unknown): Uint8Array {
  const out: number[] = [];
  encodeInto(value, out);
  return new Uint8Array(out);
}

class IncompleteError extends Error {
  constructor() {
    super("Incomplete msgpack frame");
  }
}

function decodeAt(bytes: Uint8Array, offset: number): { value: MsgpackValue; nextOffset: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ensure = (needed: number) => {
    if (offset + needed > bytes.byteLength) throw new IncompleteError();
  };

  ensure(1);
  const b = bytes[offset]!;
  let pos = offset + 1;

  if (b <= 0x7f) return { value: b, nextOffset: pos };
  if (b >= 0xe0) return { value: b - 256, nextOffset: pos };
  if ((b & 0xe0) === 0xa0) {
    const len = b & 0x1f;
    ensure(1 + len);
    return { value: decoder.decode(bytes.subarray(pos, pos + len)), nextOffset: pos + len };
  }
  if ((b & 0xf0) === 0x90) {
    const len = b & 0x0f;
    const arr: MsgpackValue[] = [];
    for (let i = 0; i < len; i += 1) {
      const item = decodeAt(bytes, pos);
      arr.push(item.value);
      pos = item.nextOffset;
    }
    return { value: arr, nextOffset: pos };
  }
  if ((b & 0xf0) === 0x80) {
    const len = b & 0x0f;
    const obj: Record<string, MsgpackValue> = {};
    for (let i = 0; i < len; i += 1) {
      const k = decodeAt(bytes, pos);
      pos = k.nextOffset;
      const v = decodeAt(bytes, pos);
      pos = v.nextOffset;
      obj[String(k.value)] = v.value;
    }
    return { value: obj, nextOffset: pos };
  }

  switch (b) {
    case 0xc0:
      return { value: null, nextOffset: pos };
    case 0xc2:
      return { value: false, nextOffset: pos };
    case 0xc3:
      return { value: true, nextOffset: pos };
    case 0xc4: {
      ensure(2);
      const len = bytes[pos]!;
      pos += 1;
      ensure(2 + len);
      return { value: bytes.slice(pos, pos + len), nextOffset: pos + len };
    }
    case 0xc5: {
      ensure(3);
      const len = view.getUint16(pos, false);
      pos += 2;
      ensure(3 + len);
      return { value: bytes.slice(pos, pos + len), nextOffset: pos + len };
    }
    case 0xc6: {
      ensure(5);
      const len = view.getUint32(pos, false);
      pos += 4;
      ensure(5 + len);
      return { value: bytes.slice(pos, pos + len), nextOffset: pos + len };
    }
    case 0xc7:
    case 0xc8:
    case 0xc9: {
      const lenBytes = b === 0xc7 ? 1 : b === 0xc8 ? 2 : 4;
      ensure(1 + lenBytes + 1);
      const len =
        lenBytes === 1
          ? bytes[pos]!
          : lenBytes === 2
            ? view.getUint16(pos, false)
            : view.getUint32(pos, false);
      pos += lenBytes;
      const type = view.getInt8(pos);
      pos += 1;
      ensure(1 + lenBytes + 1 + len);
      return { value: new MsgpackExt(type, bytes.slice(pos, pos + len)), nextOffset: pos + len };
    }
    case 0xca: {
      ensure(5);
      return { value: view.getFloat32(pos, false), nextOffset: pos + 4 };
    }
    case 0xcb: {
      ensure(9);
      return { value: view.getFloat64(pos, false), nextOffset: pos + 8 };
    }
    case 0xcc:
      ensure(2);
      return { value: bytes[pos]!, nextOffset: pos + 1 };
    case 0xcd:
      ensure(3);
      return { value: view.getUint16(pos, false), nextOffset: pos + 2 };
    case 0xce:
      ensure(5);
      return { value: view.getUint32(pos, false), nextOffset: pos + 4 };
    case 0xcf:
      ensure(9);
      return { value: Number(view.getBigUint64(pos, false)), nextOffset: pos + 8 };
    case 0xd0:
      ensure(2);
      return { value: view.getInt8(pos), nextOffset: pos + 1 };
    case 0xd1:
      ensure(3);
      return { value: view.getInt16(pos, false), nextOffset: pos + 2 };
    case 0xd2:
      ensure(5);
      return { value: view.getInt32(pos, false), nextOffset: pos + 4 };
    case 0xd3:
      ensure(9);
      return { value: Number(view.getBigInt64(pos, false)), nextOffset: pos + 8 };
    case 0xd4:
    case 0xd5:
    case 0xd6:
    case 0xd7:
    case 0xd8: {
      const len = 1 << (b - 0xd4);
      ensure(2 + len);
      const type = view.getInt8(pos);
      pos += 1;
      return { value: new MsgpackExt(type, bytes.slice(pos, pos + len)), nextOffset: pos + len };
    }
    case 0xd9: {
      ensure(2);
      const len = bytes[pos]!;
      pos += 1;
      ensure(2 + len);
      return { value: decoder.decode(bytes.subarray(pos, pos + len)), nextOffset: pos + len };
    }
    case 0xda: {
      ensure(3);
      const len = view.getUint16(pos, false);
      pos += 2;
      ensure(3 + len);
      return { value: decoder.decode(bytes.subarray(pos, pos + len)), nextOffset: pos + len };
    }
    case 0xdb: {
      ensure(5);
      const len = view.getUint32(pos, false);
      pos += 4;
      ensure(5 + len);
      return { value: decoder.decode(bytes.subarray(pos, pos + len)), nextOffset: pos + len };
    }
    case 0xdc:
    case 0xdd: {
      const lenBytes = b === 0xdc ? 2 : 4;
      ensure(1 + lenBytes);
      const len = lenBytes === 2 ? view.getUint16(pos, false) : view.getUint32(pos, false);
      pos += lenBytes;
      const arr: MsgpackValue[] = [];
      for (let i = 0; i < len; i += 1) {
        const item = decodeAt(bytes, pos);
        arr.push(item.value);
        pos = item.nextOffset;
      }
      return { value: arr, nextOffset: pos };
    }
    case 0xde:
    case 0xdf: {
      const lenBytes = b === 0xde ? 2 : 4;
      ensure(1 + lenBytes);
      const len = lenBytes === 2 ? view.getUint16(pos, false) : view.getUint32(pos, false);
      pos += lenBytes;
      const obj: Record<string, MsgpackValue> = {};
      for (let i = 0; i < len; i += 1) {
        const k = decodeAt(bytes, pos);
        pos = k.nextOffset;
        const v = decodeAt(bytes, pos);
        pos = v.nextOffset;
        obj[String(k.value)] = v.value;
      }
      return { value: obj, nextOffset: pos };
    }
    default:
      throw new Error(`Unsupported msgpack format byte: 0x${b.toString(16)}`);
  }
}

export function decodeMsgpack(bytes: Uint8Array): MsgpackValue {
  return decodeAt(bytes, 0).value;
}

export class MsgpackStreamDecoder {
  private buffer: Uint8Array = new Uint8Array(0);

  push(chunk: Uint8Array): MsgpackValue[] {
    if (chunk.byteLength === 0) return [];
    const combined = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    combined.set(this.buffer, 0);
    combined.set(chunk, this.buffer.byteLength);
    this.buffer = combined;

    const messages: MsgpackValue[] = [];
    let offset = 0;
    while (offset < this.buffer.byteLength) {
      try {
        const { value, nextOffset } = decodeAt(this.buffer, offset);
        messages.push(value);
        offset = nextOffset;
      } catch (error) {
        if (error instanceof IncompleteError) break;
        throw error;
      }
    }
    if (offset > 0) {
      this.buffer = this.buffer.slice(offset);
    }
    return messages;
  }
}

interface PendingCall {
  resolve: (value: MsgpackValue) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class MsgpackRpcClient {
  private socket: net.Socket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly decoder = new MsgpackStreamDecoder();

  constructor(
    private readonly socketPath: string,
    private readonly requestTimeoutMs = 5_000,
  ) {}

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed && this.socket.writable;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(this.socketPath);
      const onError = (err: Error) => {
        sock.destroy();
        reject(err);
      };
      sock.once("error", onError);
      sock.once("connect", () => {
        sock.off("error", onError);
        this.socket = sock;
        sock.on("data", (chunk: Buffer) => this.handleData(new Uint8Array(chunk)));
        sock.on("error", (err) => this.failAll(err));
        sock.on("close", () => {
          this.socket = null;
          this.failAll(new Error("Neovim RPC socket closed"));
        });
        resolve();
      });
    });
  }

  private handleData(chunk: Uint8Array): void {
    const frames = this.decoder.push(chunk);
    for (const frame of frames) {
      if (!Array.isArray(frame) || frame.length < 4) continue;
      const [type, msgid, error, result] = frame;
      if (type !== 1 || typeof msgid !== "number") continue;
      const entry = this.pending.get(msgid);
      if (!entry) continue;
      clearTimeout(entry.timer);
      this.pending.delete(msgid);
      if (error !== null && error !== undefined) {
        const message = Array.isArray(error) ? String(error[1] ?? error[0]) : String(error);
        entry.reject(new Error(`RPC error: ${message}`));
      } else {
        entry.resolve(result as MsgpackValue);
      }
    }
  }

  private failAll(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  async request<T = MsgpackValue>(method: string, params: readonly unknown[] = []): Promise<T> {
    if (!this.connected) {
      await this.connect();
    }
    const sock = this.socket;
    if (!sock) throw new Error("RPC socket unavailable");

    const id = this.nextId++;
    const payload = encodeMsgpack([0, id, method, params]);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout calling ${method}`));
      }, this.requestTimeoutMs);

      this.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      sock.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  async close(): Promise<void> {
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    this.failAll(new Error("RPC client closed"));
    sock.destroy();
  }
}
