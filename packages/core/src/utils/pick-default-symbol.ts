import type { ActiveSymbol } from '../types';

const DEFAULT_SYMBOL = '1HZ100V';

const isOpen = (symbol: ActiveSymbol) => symbol.exchange_is_open === 1;

const fromFavorites = (symbols: ActiveSymbol[]): ActiveSymbol | undefined => {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem('cq-favorites');
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, string[]>;
    const favorites: string[] = parsed['chartTitle&Comparison'] ?? [];
    for (const favorite of favorites) {
      const match = symbols.find(symbol => symbol.underlying_symbol === favorite && isOpen(symbol));
      if (match) return match;
    }
  } catch {
    // Malformed localStorage entry — ignore it.
  }
  return undefined;
};

/**
 * Picks an open default symbol. Explicit URL preferences and chart favorites
 * remain respected; otherwise choose an available random-index market before
 * falling back to the formerly hard-coded Volatility 100 (1s).
 */
export function pickDefaultSymbol(symbols: ActiveSymbol[], preferredSymbol?: string): ActiveSymbol {
  if (!symbols.length) throw new Error('No active symbols available');

  if (preferredSymbol) {
    const preferred = symbols.find(symbol => symbol.underlying_symbol === preferredSymbol && isOpen(symbol));
    if (preferred) return preferred;
  }

  const favorite = fromFavorites(symbols);
  if (favorite) return favorite;

  const randomIndex = symbols.find(symbol => symbol.submarket === 'random_index' && isOpen(symbol));
  if (randomIndex) return randomIndex;

  const fallbackVolatility = symbols.find(symbol => symbol.underlying_symbol === DEFAULT_SYMBOL && isOpen(symbol));
  if (fallbackVolatility) return fallbackVolatility;

  const majorPairsOpen = symbols.find(symbol => symbol.submarket === 'major_pairs' && isOpen(symbol));
  if (majorPairsOpen) return majorPairsOpen;

  const majorPairsAny = symbols.find(symbol => symbol.submarket === 'major_pairs');
  return majorPairsAny ?? symbols[0];
}
