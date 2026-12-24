/** The words of a query, each of which a hit must have. */
export const queryWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);
