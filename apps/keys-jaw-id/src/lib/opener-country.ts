const COUNTRY_PATTERN = /^[A-Z]{2}$/;

/**
 * Vercel's two-letter country code for the IP that opened the page, or nothing when the header is missing or not two
 * capital letters. None of Vercel's other geo headers (city, region, coordinates) is read. The country is for
 * analytics only: it is never shown to the owner and never decides anything.
 */
export function openerCountry(headers: Pick<Headers, 'get'>): string | undefined {
  const value = headers.get('x-vercel-ip-country') ?? '';
  return COUNTRY_PATTERN.test(value) ? value : undefined;
}
