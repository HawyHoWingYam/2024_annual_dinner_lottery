import { createInteractionApp } from './app.mjs';

const port = Number(process.env.INTERACTION_PORT || 18890);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_PORT');
const app = createInteractionApp();
await app.locals.store.ready;
const server = app.listen(port, '127.0.0.1', () => console.log('A3 http://127.0.0.1:' + port));
async function shutdown() {
  const stopped = app.locals.close();
  server.close();
  await stopped;
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
