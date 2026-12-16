// Runs before first paint (blocking script in <head>) so a saved choice never flashes the other theme.
import { applyTheme, readTheme } from './theme';

let storage: Storage | undefined;
try {
  storage = localStorage;
} catch {
  storage = undefined;
}
applyTheme(document, readTheme(storage));
