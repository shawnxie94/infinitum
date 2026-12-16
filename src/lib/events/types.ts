import type { AdminEventBriefingConfig } from "@/lib/settings/types";

export type EventBriefingEntryType = "cluster" | "single";
export type EventBriefingTag = "all" | "follow_up" | "new_content";

export const EVENT_BRIEFING_TAG_OPTIONS: Array<{ value: EventBriefingTag; label: string }> = [
  { value: "all", label: "所有" },
  { value: "follow_up", label: "新进展" },
  { value: "new_content", label: "新内容" },
];

export function normalizeEventBriefingTag(value: string | null | undefined): EventBriefingTag {
  return value === "follow_up" || value === "new_content" ? value : "all";
}

export type EventBriefingChannelDTO = {
  id: string;
  name: string;
  sourceGroupIds: string[];
  enabled: boolean;
  sortOrder: number;
  dailyReportMinQuota?: number | null;
  count: number;
};

export type EventBriefingOptions = {
  date?: string | null;
  page?: number;
  pageSize?: number;
  channelId?: string | null;
  tag?: EventBriefingTag | null;
  now?: Date;
};

export type EventBriefingPaginationDTO = {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
};

export type EventBriefingSummaryDTO = {
  eventCount: number;
};

export type EventBriefingEntryDTO = {
  id: string;
  type: EventBriefingEntryType;
  title: string;
  summary: string;
  qualityScore: number;
  rankScore: number;
  isFollowUp: boolean;
  sourceCount: number;
  itemCount: number;
  newItemCountOnDate: number;
  newSourceCountOnDate: number;
  latestCreatedAt: string;
  latestPublishedAt: string;
  latestEffectiveAt?: string;
  eventType: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  eventDate: string | null;
  detailHref: string;
  channelId?: string;
  channelName?: string;
  channelDailyReportMinQuota?: number | null;
  items: EventBriefingItemDTO[];
};

export type EventBriefingChannelEntriesDTO = {
  channel: EventBriefingChannelDTO;
  entries: EventBriefingEntryDTO[];
};

export type AllChannelEventBriefingsDTO = {
  date: string;
  tag: EventBriefingTag;
  timezone: "Asia/Shanghai";
  generatedAt: string;
  channels: EventBriefingChannelEntriesDTO[];
};

export type EventBriefingItemDTO = {
  id: string;
  parentItemId?: string | null;
  title: string;
  summary: string;
  sourceName: string;
  author?: string | null;
  originalUrl: string;
  publishedAt: string;
  publishedAtKnown?: boolean;
  createdAt: string;
  qualityScore: number;
};

export type EventBriefingDTO = {
  date: string;
  tag: EventBriefingTag;
  channel: EventBriefingChannelDTO;
  channels: EventBriefingChannelDTO[];
  timezone: "Asia/Shanghai";
  generatedAt: string;
  summary: EventBriefingSummaryDTO;
  pagination: EventBriefingPaginationDTO;
  entries: EventBriefingEntryDTO[];
};

export type EventBriefingConfigForRuntime = AdminEventBriefingConfig;

export type EventCandidateEntity = {
  name: string;
  normalized: string;
};

export type EventCandidateSource = {
  id: string;
  name: string;
  groupId: string | null;
  weight?: number;
  isPrimary?: boolean;
};

export type EventCandidateItem = {
  id: string;
  parentItemId?: string | null;
  title: string;
  summary: string;
  sourceName: string;
  author?: string | null;
  originalUrl: string;
  publishedAt: Date;
  publishedAtKnown: boolean;
  createdAt: Date;
  qualityScore: number;
};

export type EventBriefingCandidate = {
  id: string;
  type: EventBriefingEntryType;
  title: string;
  summary: string;
  qualityScore: number;
  sourceCount: number;
  itemCount: number;
  newItemCountOnDate: number;
  newSourceCountOnDate: number;
  latestCreatedAt: Date;
  latestPublishedAt: Date;
  earliestCreatedAt: Date;
  representativeUrl: string;
  eventType: string | null;
  eventSubject: string | null;
  eventAction: string | null;
  eventObject: string | null;
  eventDate: string | null;
  isFollowUp: boolean;
  maxSourceWeight?: number;
  hasPrimarySource?: boolean;
  entities: EventCandidateEntity[];
  sources: EventCandidateSource[];
  items: EventCandidateItem[];
  searchText: string;
};

export type EventBriefingDateRange = {
  date: string;
  start: Date;
  end: Date;
  timezone: "Asia/Shanghai";
};
