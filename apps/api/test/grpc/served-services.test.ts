// The server starts only with services on SERVED_SERVICES (grpc/routes.ts), the list the canary, the leak contract and the
// PDF gate look at: whatever a source file is written like, what is registered is what counts.
import { type DescService } from '@bufbuild/protobuf';
import type { ConnectRouter } from '@connectrpc/connect';
import { afterEach, describe, expect, it } from 'vitest';
import { PictureStoreService } from '../../src/gen/media/pictures/v1/picture_store_pb.js';
import { Health } from '../../src/gen/grpc/health/v1/health_pb.js';
import { PictureService } from '../../src/gen/nwfl/mensa/v1/pictures_pb.js';
import { SERVED_SERVICES, apiRoutes } from '../../src/grpc/routes.js';
import { createGrpcServer } from '../../src/grpc/server.js';
import { createStructuredLogger } from '../../src/platform/logger.js';
import { closeHard, listen } from '../helpers/servers.js';

const ours = apiRoutes({
  db: { query: () => Promise.reject(new Error('not asked')) } as never,
  logger: createStructuredLogger({ sink: () => {} }),
  readiness: { draining: false, startDraining: () => {}, check: () => Promise.resolve({ ready: true, db: 'ok', draining: false }) },
});
const beside = (more: (router: ConnectRouter) => void) => (router: ConnectRouter): void => {
  ours(router);
  more(router);
};

describe('the services the server starts with', () => {
  let stop: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await stop?.();
    stop = undefined;
  });

  it('starts with the routes of the api, and with a part of them', async () => {
    for (const routes of [ours, (router: ConnectRouter) => void router.service(Health, {})]) {
      const server = createGrpcServer({ routes });
      await expect(listen(server)).resolves.toMatch(/^http/);
      await closeHard(server);
    }
  });

  it.each<[string, (router: ConnectRouter) => void]>([
    ['beside the routes of the api', (router) => void router.service(PictureStoreService, {})],
    ['by a name put together', (router) => void (router as unknown as Record<string, (service: DescService, handlers: object) => void>)[['ser', 'vice'].join('')]!(PictureStoreService, {})],
    ['one method that says it belongs to one of ours', (router) => void router.rpc({ ...PictureStoreService.method.putPicture, parent: PictureService } as never, (() => Promise.reject(new Error('not asked'))) as never)],
    [
      'a handler that says so once it is registered',
      (router) => {
        router.rpc(PictureStoreService.method.putPicture, () => Promise.reject(new Error('not asked')));
        (router.handlers.at(-1) as unknown as { service: DescService }).service = PictureService;
      },
    ],
    [
      'one of ours at an address of the store',
      (router) => {
        (router.handlers.at(-1) as unknown as { requestPath: string }).requestPath = '/media.pictures.v1.PictureStoreService/PutPicture';
      },
    ],
    ['one method alone', (router) => void router.rpc(PictureStoreService.method.putPicture, () => Promise.reject(new Error('not asked')))],
  ])('refuses one service more: %s', (_how, more) => {
    expect(() => createGrpcServer({ routes: beside(more) })).toThrow(/^the server does not start: .* is not on SERVED_SERVICES \(grpc\/routes\.ts\)$/);
  });

  it('is not taken in by a name: another service under one of ours is refused', () => {
    const copy = { ...PictureStoreService, typeName: PictureService.typeName } as unknown as typeof PictureStoreService;
    expect(() => createGrpcServer({ routes: beside((router) => void router.service(copy, {})) })).toThrow('is not on SERVED_SERVICES');
  });

  it('has a list nobody can add to while the api runs', () => {
    expect(() => (SERVED_SERVICES as DescService[]).push(PictureStoreService)).toThrow(TypeError);
    expect(() => createGrpcServer({ routes: beside((router) => void router.service(PictureStoreService, {})) })).toThrow('media.pictures.v1.PictureStoreService/PutPicture is not on SERVED_SERVICES');
  });

  it('has our own services and the health check on the list, and no other', () => {
    expect(SERVED_SERVICES.map((service) => service.typeName).filter((name) => !name.startsWith('nwfl.mensa.v1.'))).toEqual([Health.typeName]);
  });
});
