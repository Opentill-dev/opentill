import { loadTurnstile } from '../shared/turnstile';
import { readSiteKey, ShopApp, slugFromPath } from './app';

void new ShopApp(
  { doc: document, fetch: (i, init) => fetch(i, init), loadTurnstile: () => loadTurnstile(document), navigate: (u) => location.assign(u) },
  slugFromPath(location.pathname),
  readSiteKey(document),
).start();
