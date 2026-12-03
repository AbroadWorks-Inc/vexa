/**
 * Reads the Zoom RTMS session meeting-api leaves at `rtms_session:meeting:{id}`.
 *
 * A READ, not a subscription. A Zoom pod starts minutes before its meeting, so a command
 * published the instant Zoom rings can land before the pod is listening — and redis pub/sub keeps
 * nothing for a late subscriber. Asking cannot miss what has already happened.
 *
 * L3-testable through the injected `read` in `startRtmsSession`'s `awaitSession` seam; this
 * factory is the live node-redis wiring only, mirroring `acts-redis.ts`.
 */
import { createClient } from 'redis';
import { makeLazyConnect } from './redis-lazy-connect.js';

export interface RtmsSessionStore {
  get(key: string): Promise<string | null>;
  quit(): Promise<void>;
}

export function redisSessionStoreFrom(redisUrl: string): RtmsSessionStore {
  const client = createClient({ url: redisUrl });
  client.on('error', (err: unknown) => {
    console.error(`[bot] redis (rtms session) error: ${(err as Error)?.message ?? String(err)}`);
  });
  // Shared idempotent lazy connect, as the acts subscriber and transcript writer use.
  const lazy = makeLazyConnect(client);
  return {
    async get(key) {
      await lazy.ensure();
      return await client.get(key);
    },
    async quit() {
      await lazy.quit();
    },
  };
}
