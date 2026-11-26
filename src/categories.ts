import type { IconName } from './icons/lucide';

/**
 * Icon per recipe category. Keys are lower case.
 * Categories that are not listed here (e.g. new ones from the generator) get the cutlery icon.
 */
const CATEGORY_ICONS: Record<string, IconName> = {
  kuchen: 'cake-slice',
  torte: 'cake',
  dessert: 'ice-cream-bowl',
  'gebäck': 'croissant',
  'plätzchen': 'cookie',
  kekse: 'cookie',
  brot: 'wheat',
  mehlspeise: 'dessert',
  fisch: 'fish',
  fleisch: 'ham',
  hauptgericht: 'cooking-pot',
  suppe: 'soup',
  eintopf: 'soup',
  beilage: 'salad',
  salat: 'leafy-green',
  snack: 'popcorn',
  'frühstück': 'egg-fried',
  'getränk': 'cup-soda',
};

export function categoryIcon(category: string | undefined): IconName {
  return CATEGORY_ICONS[(category ?? '').trim().toLowerCase()] ?? 'utensils';
}
