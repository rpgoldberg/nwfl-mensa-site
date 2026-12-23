// The headers of a raw gRPC call, with or without a caller's mesh name and a token.
import type http2 from 'node:http2';

export const HEALTH = '/grpc.health.v1.Health/Check';

export function callHeaders(path: string, { name, token }: { name?: string | string[] | undefined; token?: string } = {}): http2.OutgoingHttpHeaders {
  return {
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/grpc',
    te: 'trailers',
    ...(name === undefined ? {} : { 'l5d-client-id': name }),
    ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
  };
}
