import { browserDeps, CheckoutApp, invoiceIdFromPath, readConfig } from './app';

const deps = browserDeps(document);
new CheckoutApp(deps, readConfig(document), invoiceIdFromPath(location.pathname)).start();
