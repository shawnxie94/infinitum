import type { DailyReportTemplateBlock, NormalizedDailyReportTemplate } from "./template";
import type { DailyReportPlanningCandidateBrief } from "./types";

type Brief = Pick<DailyReportPlanningCandidateBrief, "candidateId" | "suggestedBlockKey" | "relevanceScore">;

// The prior is only an input to local allocation, never a writing or review requirement.
export function withoutSectionPrior(block: DailyReportTemplateBlock) {
  if (block.type !== "section" || block.recommendedItems == null) return block;
  const copy = { ...block };
  delete copy.recommendedItems;
  return copy;
}

export function suggestDailyReportCounts(template: NormalizedDailyReportTemplate, briefs: Brief[]) {
  if (template.recommendedTotal == null) return null;
  const rows = template.blocks.filter(block => block.type === "section").map(block => ({
    key: block.key!,
    prior: block.recommendedItems ?? 0,
    quality: 0,
    supply: 0,
    min: block.minItems ?? 0,
    max: block.maxItems ?? Infinity,
    weight: 0,
    count: 0,
    remainder: 0,
  }));
  const byKey = new Map(rows.map(row => [row.key, row]));
  const seen = new Set<number>();
  for (const brief of briefs) {
    if (seen.has(brief.candidateId)) continue;
    seen.add(brief.candidateId);
    const row = byKey.get(brief.suggestedBlockKey ?? "");
    if (!row) continue;
    row.supply++;
    // The common factor 1/100² cancels when normalizing quality.
    row.quality += (brief.relevanceScore ?? 0) ** 2;
  }
  const quality = rows.reduce((sum, row) => sum + row.quality, 0);
  const prior = rows.reduce((sum, row) => sum + row.prior, 0);
  for (const row of rows) {
    row.max = Math.min(row.max, row.supply);
    row.min = Math.min(row.min, row.max);
    row.weight = 0.5 * (quality ? row.quality / quality : 0) + 0.5 * (prior ? row.prior / prior : 0);
  }
  let remaining = Math.min(template.recommendedTotal, template.maxTotal ?? Infinity,
    rows.reduce((sum, row) => sum + row.max, 0));
  let active = rows.filter(row => row.max > 0);
  // Solve count = clamp(scale * weight, min, max). Fix only bounds that
  // cannot move when the next pass adjusts the scale.
  while (active.length) {
    const total = active.reduce((sum, row) => sum + row.weight, 0);
    let allocated = 0;
    for (const row of active) {
      const share = remaining * (total ? row.weight / total : 1 / active.length);
      row.count = Math.max(row.min, Math.min(row.max, share));
      allocated += row.count;
    }
    if (Math.abs(allocated - remaining) < 1e-9) {
      for (const row of active) {
        row.remainder = Math.round((row.count % 1) * 1e10);
        row.count = Math.floor(row.count);
        remaining -= row.count;
      }
      for (const row of active.sort((a, b) => b.remainder - a.remainder)) {
        if (remaining && row.count < row.max) {
          row.count++;
          remaining--;
        }
      }
      break;
    }
    const fixMinimum = allocated > remaining;
    active = active.filter(row => {
      if (row.count !== (fixMinimum ? row.min : row.max)) return true;
      remaining -= row.count;
      return false;
    });
  }
  return new Map(rows.map(row => [row.key, row.count]));
}
