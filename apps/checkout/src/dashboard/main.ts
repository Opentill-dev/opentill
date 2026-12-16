import { Dashboard } from './app';
import { initThemeSwitch } from './theme';

let storage: Storage | undefined;
try {
  storage = sessionStorage;
} catch {
  storage = undefined;
}
void new Dashboard({ doc: document, storage }).start();

try {
  initThemeSwitch(document, localStorage);
} catch {
  initThemeSwitch(document);
}
