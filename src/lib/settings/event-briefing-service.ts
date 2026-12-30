import type { EventBriefingConfig } from "@prisma/client";

import { prisma } from "@/lib/db";
import { invalidateEventBriefingCache } from "@/lib/events/cache";
import { toIsoString } from "@/lib/settings/core";
import type {
  AdminEventBriefingChannel,
  AdminEventBriefingConfig,
} from "@/lib/settings/types";

export const EVENT_BRIEFING_MIN_RANK_SCORE_MIN = 0;
export const EVENT_BRIEFING_MIN_RANK_SCORE_MAX = 100;
export const EVENT_BRIEFING_CHANNEL_DAILY_QUOTA_MIN = 1;
export const EVENT_BRIEFING_CHANNEL_DAILY_QUOTA_MAX = 500;
export type SaveEventBriefingConfigInput = {
  minRankScore: number;
  channels?: AdminEventBriefingChannel[];
};

export const DEFAULT_EVENT_BRIEFING_CHANNEL_ID = "important";
export const DEFAULT_EVENT_BRIEFING_CHANNEL_NAME = "重点事件";
const MAX_EVENT_BRIEFING_CHANNELS = 12;
const MAX_EVENT_BRIEFING_CHANNEL_NAME_LENGTH = 24;

const DEFAULT_EVENT_BRIEFING_CHANNEL: AdminEventBriefingChannel = {
  id: DEFAULT_EVENT_BRIEFING_CHANNEL_ID,
  name: DEFAULT_EVENT_BRIEFING_CHANNEL_NAME,
  sourceGroupIds: [],
  enabled: true,
  sortOrder: 0,
  dailyReportMinQuota: null,
};

function normalizeDailyReportMinQuota(value: unknown): number | null {
  if (value === null || value === undefined || value === "") {
    return null;
  }
  const parsed = typeof value === "number" ? value : Number(value);
  if (
    !Number.isInteger(parsed) ||
    parsed < EVENT_BRIEFING_CHANNEL_DAILY_QUOTA_MIN ||
    parsed > EVENT_BRIEFING_CHANNEL_DAILY_QUOTA_MAX
  ) {
    return null;
  }
  return parsed;
}

function assertIntRange(value: number, field: string, min: number, max: number) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} 需为 ${min}-${max} 的整数。`);
  }
}

function normalizeChannelId(value: string | null | undefined, index: number) {
  const normalized = (value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

  return normalized || `channel-${index + 1}`;
}

function normalizeChannelSourceGroupIds(value: unknown) {
  if (!Array.isArray(value)) {
    return [];
  }

  return [...new Set(value.map((entry) => String(entry ?? "").trim()).filter(Boolean))].slice(0, 50);
}

function normalizeEventBriefingChannels(input: AdminEventBriefingChannel[], options?: { fallbackToDefault?: boolean }) {
  const seenIds = new Set<string>();
  const result: AdminEventBriefingChannel[] = [];

  for (const [index, channel] of input.entries()) {
    const name = String(channel.name ?? "").trim();
    const baseId = normalizeChannelId(channel.id, index);
    let id = baseId;
    let duplicateIndex = 2;

    while (seenIds.has(id)) {
      id = `${baseId}-${duplicateIndex}`;
      duplicateIndex += 1;
    }

    if (!name) {
      continue;
    }

    seenIds.add(id);
    result.push({
      id,
      name: name.slice(0, MAX_EVENT_BRIEFING_CHANNEL_NAME_LENGTH),
      sourceGroupIds: normalizeChannelSourceGroupIds(channel.sourceGroupIds),
      enabled: channel.enabled !== false,
      sortOrder: Number.isInteger(channel.sortOrder) ? channel.sortOrder : index,
      dailyReportMinQuota: normalizeDailyReportMinQuota(channel.dailyReportMinQuota),
    });

    if (result.length >= MAX_EVENT_BRIEFING_CHANNELS) {
      break;
    }
  }

  if (result.length === 0 && options?.fallbackToDefault !== false) {
    return [DEFAULT_EVENT_BRIEFING_CHANNEL];
  }

  return result.sort((left, right) => left.sortOrder - right.sortOrder || left.name.localeCompare(right.name));
}

function parseEventBriefingChannels(raw: string) {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return normalizeEventBriefingChannels(
        parsed
          .map((entry): AdminEventBriefingChannel | null => {
            if (!entry || typeof entry !== "object") {
              return null;
            }

            const id = "id" in entry ? entry.id : null;
            const name = "name" in entry ? entry.name : null;
            const sourceGroupIds = "sourceGroupIds" in entry ? entry.sourceGroupIds : [];
            const enabled = "enabled" in entry ? entry.enabled : true;
            const sortOrder = "sortOrder" in entry ? entry.sortOrder : 0;
            const dailyReportMinQuota = "dailyReportMinQuota" in entry ? entry.dailyReportMinQuota : null;

            if (typeof name !== "string") {
              return null;
            }

            return {
              id: typeof id === "string" ? id : "",
              name,
              sourceGroupIds: normalizeChannelSourceGroupIds(sourceGroupIds),
              enabled: enabled !== false,
              sortOrder: typeof sortOrder === "number" ? sortOrder : Number(sortOrder),
              dailyReportMinQuota: normalizeDailyReportMinQuota(dailyReportMinQuota),
            };
          })
          .filter((entry): entry is AdminEventBriefingChannel => Boolean(entry)),
      );
    }
  } catch {
    // fall through
  }

  return [DEFAULT_EVENT_BRIEFING_CHANNEL];
}

export function validateEventBriefingConfigInput(input: SaveEventBriefingConfigInput) {
  assertIntRange(input.minRankScore, "最低入选分", EVENT_BRIEFING_MIN_RANK_SCORE_MIN, EVENT_BRIEFING_MIN_RANK_SCORE_MAX);
  for (const channel of input.channels ?? []) {
    if (channel.dailyReportMinQuota !== undefined && channel.dailyReportMinQuota !== null) {
      assertIntRange(
        channel.dailyReportMinQuota,
        "日报保底",
        EVENT_BRIEFING_CHANNEL_DAILY_QUOTA_MIN,
        EVENT_BRIEFING_CHANNEL_DAILY_QUOTA_MAX,
      );
    }
  }
  const channels = normalizeEventBriefingChannels(input.channels ?? [DEFAULT_EVENT_BRIEFING_CHANNEL], {
    fallbackToDefault: false,
  });

  if (channels.length === 0) {
    throw new Error("至少需要配置一个速览频道。");
  }
  if (!channels.some((channel) => channel.enabled)) {
    throw new Error("至少需要启用一个速览频道。");
  }
}

export async function readEventBriefingConfig() {
  const row = await prisma.eventBriefingConfig.findFirst({
    select: { minRankScore: true, briefingChannelsJson: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return {
    minRankScore: row?.minRankScore ?? 0,
    channels: parseEventBriefingChannels(row?.briefingChannelsJson ?? "[]"),
  };
}

export async function ensureEventBriefingConfig(): Promise<EventBriefingConfig> {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.eventBriefingConfig.findFirst({
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });

    if (existing) {
      return existing;
    }

    return tx.eventBriefingConfig.create({ data: {} });
  });
}

export function serializeAdminEventBriefingConfig(config: EventBriefingConfig): AdminEventBriefingConfig {
  return {
    id: config.id,
    minRankScore: config.minRankScore,
    channels: parseEventBriefingChannels(config.briefingChannelsJson),
    createdAt: toIsoString(config.createdAt),
    updatedAt: toIsoString(config.updatedAt),
  };
}

export async function updateEventBriefingConfig(input: SaveEventBriefingConfigInput) {
  validateEventBriefingConfigInput(input);
  const current = await ensureEventBriefingConfig();
  const channels = input.channels ?? parseEventBriefingChannels(current.briefingChannelsJson);
  const config = await prisma.eventBriefingConfig.update({
    where: { id: current.id },
    data: {
      minRankScore: input.minRankScore,
      briefingChannelsJson: JSON.stringify(normalizeEventBriefingChannels(channels)),
    },
  });

  invalidateEventBriefingCache();
  return serializeAdminEventBriefingConfig(config);
}
