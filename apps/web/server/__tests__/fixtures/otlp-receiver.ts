// LOGVIEWS-M3: an in-process OTLP/gRPC trace receiver for tests, over plain HTTP/2 (h2c, as the meshed
// SDK sends it). It keeps every request's raw bytes and decodes them into plain JSON, so a test asserts
// on what went over the wire, not on a getter. It can also refuse (UNAVAILABLE) or hang, as a collector
// that is down or slow does.
import http2 from 'node:http2';
import type { AddressInfo } from 'node:net';

export type Mode = 'ok' | 'refuse' | 'hang';

/** A decoded span, as the OTLP proto has it. Ids as lower-case hex. */
export interface WireSpan {
  traceId: string;
  spanId: string;
  traceState?: string;
  parentSpanId?: string;
  name: string;
  kind?: number;
  attributes: Record<string, unknown>;
  droppedAttributesCount?: number;
  events: { name: string; attributes: Record<string, unknown>; droppedAttributesCount?: number }[];
  droppedEventsCount?: number;
  links: unknown[];
  droppedLinksCount?: number;
  status: { code?: number; message?: string };
  flags?: number;
}

export interface WireBatch {
  resource: Record<string, unknown>;
  scope: { name?: string; version?: string };
  spans: WireSpan[];
}

// --- A minimal protobuf reader: the wire format, and the few OTLP messages a trace export holds. ---

type Field = { no: number; wire: number; value: bigint | Buffer };

function fields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): bigint => {
    let shift = 0n;
    let v = 0n;
    for (;;) {
      const b = buf[i++] as number;
      v |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) return v;
      shift += 7n;
    }
  };
  while (i < buf.length) {
    const key = Number(varint());
    const no = key >> 3;
    const wire = key & 7;
    if (wire === 0) out.push({ no, wire, value: varint() });
    else if (wire === 1) {
      out.push({ no, wire, value: buf.readBigUInt64LE(i) });
      i += 8;
    } else if (wire === 2) {
      const len = Number(varint());
      out.push({ no, wire, value: buf.subarray(i, i + len) });
      i += len;
    } else if (wire === 5) {
      out.push({ no, wire, value: BigInt(buf.readUInt32LE(i)) });
      i += 4;
    } else throw new Error(`wire type ${wire}`);
  }
  return out;
}

const text = (f: Field): string => (f.value as Buffer).toString('utf8');
const hex = (f: Field): string => (f.value as Buffer).toString('hex');
const num = (f: Field): number => Number(f.value as bigint);

function anyValue(buf: Buffer): unknown {
  const [f] = fields(buf);
  if (!f) return null;
  switch (f.no) {
    case 1:
      return text(f);
    case 2:
      return num(f) !== 0;
    case 3:
      return num(f);
    case 4:
      return (f.value as Buffer).readDoubleLE(0);
    default:
      // Arrays, key-value lists and bytes: kept raw, so a test sees that one was sent at all.
      return { raw: (f.value as Buffer).toString('utf8') };
  }
}

function keyValues(list: Field[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const kv of list) {
    let key = '';
    let value: unknown = null;
    for (const f of fields(kv.value as Buffer)) {
      if (f.no === 1) key = text(f);
      if (f.no === 2) value = anyValue(f.value as Buffer);
    }
    out[key] = value;
  }
  return out;
}

function span(buf: Buffer): WireSpan {
  const s: WireSpan = { traceId: '', spanId: '', name: '', attributes: {}, events: [], links: [], status: {} };
  const attrs: Field[] = [];
  for (const f of fields(buf)) {
    if (f.no === 1) s.traceId = hex(f);
    else if (f.no === 2) s.spanId = hex(f);
    else if (f.no === 3) s.traceState = text(f);
    else if (f.no === 4) s.parentSpanId = hex(f);
    else if (f.no === 5) s.name = text(f);
    else if (f.no === 6) s.kind = num(f);
    else if (f.no === 9) attrs.push(f);
    else if (f.no === 10) s.droppedAttributesCount = num(f);
    else if (f.no === 11) {
      const ev: WireSpan['events'][number] = { name: '', attributes: {} };
      const evAttrs: Field[] = [];
      for (const g of fields(f.value as Buffer)) {
        if (g.no === 2) ev.name = text(g);
        if (g.no === 3) evAttrs.push(g);
        if (g.no === 4) ev.droppedAttributesCount = num(g);
      }
      ev.attributes = keyValues(evAttrs);
      s.events.push(ev);
    } else if (f.no === 12) s.droppedEventsCount = num(f);
    else if (f.no === 13) s.links.push((f.value as Buffer).toString('hex'));
    else if (f.no === 14) s.droppedLinksCount = num(f);
    else if (f.no === 15) {
      for (const g of fields(f.value as Buffer)) {
        if (g.no === 2) s.status.message = text(g);
        if (g.no === 3) s.status.code = num(g);
      }
    } else if (f.no === 16) s.flags = num(f);
  }
  s.attributes = keyValues(attrs);
  return s;
}

/** An ExportTraceServiceRequest, decoded into one batch per (resource, scope). */
export function decodeExport(buf: Buffer): WireBatch[] {
  const out: WireBatch[] = [];
  for (const rs of fields(buf).filter((f) => f.no === 1)) {
    let resource: Record<string, unknown> = {};
    const scopes: Field[] = [];
    for (const f of fields(rs.value as Buffer)) {
      if (f.no === 1) resource = keyValues(fields(f.value as Buffer).filter((g) => g.no === 1));
      if (f.no === 2) scopes.push(f);
    }
    for (const ss of scopes) {
      const batch: WireBatch = { resource, scope: {}, spans: [] };
      for (const f of fields(ss.value as Buffer)) {
        if (f.no === 1)
          for (const g of fields(f.value as Buffer)) {
            if (g.no === 1) batch.scope.name = text(g);
            if (g.no === 2) batch.scope.version = text(g);
          }
        if (f.no === 2) batch.spans.push(span(f.value as Buffer));
      }
      out.push(batch);
    }
  }
  return out;
}

// --- The receiver. ---

export interface Receiver {
  url: string;
  mode: Mode;
  /** The raw bytes of every export request received (gRPC frame prefix removed). */
  readonly raw: Buffer[];
  /** Every span received, with its batch's resource and scope. */
  spans(): (WireSpan & { resource: Record<string, unknown>; scope: WireBatch['scope'] })[];
  /** Resolves once `n` spans have arrived. */
  waitFor(n: number, ms?: number): Promise<void>;
  close(): Promise<void>;
}

const EXPORT_PATH = '/opentelemetry.proto.collector.trace.v1.TraceService/Export';

export async function startReceiver(mode: Mode = 'ok'): Promise<Receiver> {
  const raw: Buffer[] = [];
  const hung: http2.ServerHttp2Stream[] = [];
  const server = http2.createServer();
  const receiver: Receiver = {
    url: '',
    mode,
    raw,
    spans: () => raw.flatMap((buf) => decodeExport(buf).flatMap((b) => b.spans.map((s) => ({ ...s, resource: b.resource, scope: b.scope })))),
    waitFor: async (n, ms = 5_000) => {
      const until = Date.now() + ms;
      while (receiver.spans().length < n) {
        if (Date.now() > until) throw new Error(`waited for ${n} spans, have ${JSON.stringify(receiver.spans().map((x) => [x.resource['service.name'], x.name]))}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of hung) s.close(http2.constants.NGHTTP2_CANCEL);
        server.close(() => resolve());
        // Open client sessions would hold close() up.
        for (const session of sessions) session.destroy();
      }),
  };
  const sessions = new Set<http2.ServerHttp2Session>();
  server.on('session', (s) => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
  });
  server.on('stream', (stream, headers) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => {
      if (headers[':path'] !== EXPORT_PATH) {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '12' }, { endStream: true });
        return;
      }
      const body = Buffer.concat(chunks);
      if (receiver.mode === 'hang') {
        hung.push(stream);
        return;
      }
      if (receiver.mode === 'refuse') {
        stream.respond({ ':status': 200, 'content-type': 'application/grpc', 'grpc-status': '14', 'grpc-message': 'unavailable' }, { endStream: true });
        return;
      }
      // One length-prefixed message: a flag byte (0, not compressed) and a 4-byte length.
      raw.push(body.subarray(5, 5 + body.readUInt32BE(1)));
      stream.respond({ ':status': 200, 'content-type': 'application/grpc' }, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.end(Buffer.from([0, 0, 0, 0, 0]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  receiver.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return receiver;
}
