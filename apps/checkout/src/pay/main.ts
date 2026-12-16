import { loadTurnstile } from '../shared/turnstile';
import { readSiteKey } from '../shop/app';
import { idFromPath, PayApp } from './app';

void new PayApp(
  { doc: document, fetch: (i, init) => fetch(i, init), loadTurnstile: () => loadTurnstile(document), navigate: (u) => location.assign(u) },
  idFromPath(location.pathname),
  readSiteKey(document),
).start();
