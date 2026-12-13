const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "ref",
  "spm",
  "fbclid",
  "gclid",
]);

export function normalizeDailyReportSourceUrl(url: string) {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase();
    for (const key of [...parsed.searchParams.keys()]) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    let normalized = parsed.toString();
    if (parsed.pathname !== "/" && parsed.pathname.endsWith("/") && !parsed.search) {
      normalized = normalized.slice(0, -1);
    }
    return normalized;
  } catch {
    return trimmed.toLowerCase();
  }
}

export function deduplicateDailyReportSourcesByUrl<T extends { url: string }>(sources: T[]): T[] {
  const seenUrls = new Set<string>();
  const result: T[] = [];

  for (const source of sources) {
    const key = normalizeDailyReportSourceUrl(source.url);
    if (!key || seenUrls.has(key)) {
      continue;
    }
    seenUrls.add(key);
    result.push(source);
  }

  return result;
}
