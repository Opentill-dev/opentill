// The product name lives in ONE place, the `brand.name` message
// (src/shared/i18n.ts); everything that shows it reads it from here.
import { t } from './i18n';

export const brandName = (): string => t('brand.name');
