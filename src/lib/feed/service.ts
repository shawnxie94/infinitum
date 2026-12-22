import { cache } from "react";

import { DEFAULT_FEED_CACHE_TTL_MS, FEED_FILTER_OPTIONS_CACHE_TTL_MS, FEED_LIST_CACHE_TTL_MS, FEED_STATUS_CACHE_TTL_MS } from "@/config/constants";
import {
  getLatestFeedItemUpdate,
  getLatestFeedSourceConfigUpdate,
  listFeedFilterOptions,
  listFeedItems,
  listNewsSitemapItems,
  getLatestFetchRun,
  countDisplayItemsCreatedDuringFetchRun,
  toFetchRunSnapshot,
} from "@/lib/feed/repository";
import { withFeedCache } from "@/lib/feed/cache";

type FeedFiltersInput = Parameters<typeof listFeedItems>[0] & { isCustomRange?: boolean };
const NEWS_SITEMAP_CACHE_TTL_MS = DEFAULT_FEED_CACHE_TTL_MS;
type FeedPaginationInput = Parameters<typeof listFeedItems>[1];

const ROLLING_RANGE_CACHE_KEYS = new Set(["3d", "7d", "1m", "1y"]);

type FeedVersionProbes = {
  latestRun: Awaited<ReturnType<typeof getLatestFetchRun>>;
  latestItemUpdate: Awaited<ReturnType<typeof getLatestFeedItemUpdate>>;
};

let inFlightFeedVersionProbes: Promise<FeedVersionProbes> | null = null;

async function loadFeedVersionProbes(): Promise<FeedVersionProbes> {
  if (inFlightFeedVersionProbes) {
    return inFlightFeedVersionProbes;
  }

  const probesPromise = Promise.all([getLatestFetchRun(), getLatestFeedItemUpdate()])
    .then(([latestRun, latestItemUpdate]) => ({ latestRun, latestItemUpdate }))
    .finally(() => {
      if (inFlightFeedVersionProbes === probesPromise) {
        inFlightFeedVersionProbes = null;
      }
    });

  inFlightFeedVersionProbes = probesPromise;
  return probesPromise;
}

// React cache 保证同一次服务端渲染请求内跨组件调用复用；
// in-flight 复用则覆盖同一事件循环内的并发调用（如路由处理器/并行 Promise）。
const getRequestFeedVersionProbes = cache(loadFeedVersionProbes);

function serializeCreatedRangeStart(filters: FeedFiltersInput & { isCustomRange?: boolean }) {
  if (!filters.isCustomRange && ROLLING_RANGE_CACHE_KEYS.has(filters.range)) {
    return `range:${filters.range}`;
  }

  return filters.rangeStart?.toISOString() ?? null;
}

function serializeFeedFilters(filters: FeedFiltersInput) {
  return JSON.stringify({
    ...filters,
    rangeStart: serializeCreatedRangeStart(filters),
    rangeEnd: filters.rangeEnd?.toISOString() ?? null,
    publishedRangeStart: filters.publishedRangeStart?.toISOString() ?? null,
    publishedRangeEnd: filters.publishedRangeEnd?.toISOString() ?? null,
  });
}

function serializeFeedPagination(pagination: FeedPaginationInput) {
  return `${pagination.page}:${pagination.size}`;
}

function serializeFetchRunCacheVersion(run: Awaited<ReturnType<typeof getLatestFetchRun>>) {
  if (!run) {
    return "no-fetch-run";
  }

  return [
    run.id,
    run.status,
    run.finishedAt?.toISOString() ?? "running",
    run.itemsAdded,
    run.successCount,
    run.failureCount,
  ].join(":");
}

function serializeFeedDataCacheVersion(itemUpdate: Awaited<ReturnType<typeof getLatestFeedItemUpdate>>) {
  if (!itemUpdate) {
    return "no-feed-items";
  }

  return `${itemUpdate.id}:${itemUpdate.updatedAt.toISOString()}`;
}

function serializeFeedSourceConfigCacheVersion(
  sourceConfigUpdate: Awaited<ReturnType<typeof getLatestFeedSourceConfigUpdate>>,
) {
  const sourceVersion = sourceConfigUpdate.latestSource
    ? `${sourceConfigUpdate.latestSource.id}:${sourceConfigUpdate.latestSource.updatedAt.toISOString()}`
    : "no-sources";
  const groupVersion = sourceConfigUpdate.latestGroup
    ? `${sourceConfigUpdate.latestGroup.id}:${sourceConfigUpdate.latestGroup.updatedAt.toISOString()}`
    : "no-source-groups";

  return `${sourceVersion}:${groupVersion}`;
}

export async function getCachedFeedItems(filters: FeedFiltersInput, pagination: FeedPaginationInput) {
  const { latestRun, latestItemUpdate } = await getRequestFeedVersionProbes();
  const cacheVersion = `${serializeFetchRunCacheVersion(latestRun)}:${serializeFeedDataCacheVersion(latestItemUpdate)}`;

  return withFeedCache(
    `feed:list:${cacheVersion}:${serializeFeedFilters(filters)}:${serializeFeedPagination(pagination)}`,
    () => listFeedItems(filters, pagination),
    FEED_LIST_CACHE_TTL_MS,
  );
}

export async function getCachedNewsSitemapItems(since: Date, limit: number) {
  const normalizedLimit = Math.max(0, Math.trunc(limit));
  const timeBucket = Math.floor(since.getTime() / NEWS_SITEMAP_CACHE_TTL_MS);

  return withFeedCache(
    `feed:news-sitemap:${timeBucket}:${normalizedLimit}`,
    () => listNewsSitemapItems(since, normalizedLimit),
    NEWS_SITEMAP_CACHE_TTL_MS,
  );
}

export async function getCachedFeedFilterOptions() {
  const sourceConfigVersion = serializeFeedSourceConfigCacheVersion(await getLatestFeedSourceConfigUpdate());

  return withFeedCache(
    `feed:filter-options:${sourceConfigVersion}`,
    () => listFeedFilterOptions(),
    FEED_FILTER_OPTIONS_CACHE_TTL_MS,
  );
}

export async function getCachedLatestFetchRunSnapshot() {
  const { latestRun, latestItemUpdate } = await getRequestFeedVersionProbes();
  const cacheVersion = `${serializeFetchRunCacheVersion(latestRun)}:${serializeFeedDataCacheVersion(latestItemUpdate)}`;

  return withFeedCache(
    `feed:latest-run:${cacheVersion}`,
    async () => latestRun
      ? toFetchRunSnapshot(latestRun, {
        itemsAdded: await countDisplayItemsCreatedDuringFetchRun(latestRun),
      })
      : null,
    FEED_STATUS_CACHE_TTL_MS,
  );
}
