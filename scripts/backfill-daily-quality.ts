import { prisma } from "@/lib/db";
import { normalizeDailyReportDate } from "@/lib/daily-report/date";
import { backfillUnfinished, projectReport } from "@/lib/daily-report/quality-store";
import { DAILY_REPORT_TIMEZONE } from "@/lib/daily-report/types";

async function main() {
  const [start, end, flag, ...extra] = process.argv.slice(2);
  if (!start || !end || (flag && flag !== "--write") || extra.length) {
    throw new Error("Usage: tsx scripts/backfill-daily-quality.ts YYYY-MM-DD YYYY-MM-DD [--write]");
  }
  const from = normalizeDailyReportDate(start);
  const to = normalizeDailyReportDate(end);
  if (from > to) throw new Error("Invalid date range");
  const write = flag === "--write";
  console.log(write ? "write" : "dry-run");
  for (let day = Date.parse(from); day <= Date.parse(to); day += 86400000) {
    const date = new Date(day).toISOString().slice(0, 10);
    try {
      const missingRuns = await backfillUnfinished(date, write);
      if (missingRuns) console.log(JSON.stringify({ date, missingRuns }));
    } catch {
      console.error("task projection failed", date);
      process.exitCode = 1;
    }
    const report = await prisma.dailyReport.findUnique({
      where: { date_timezone: { date, timezone: DAILY_REPORT_TIMEZONE } },
      select: { id: true, currentRevisionId: true },
    });
    if (!report) continue;
    let after = 0;
    for (;;) {
      const revisions = await prisma.dailyReportRevision.findMany({
        where: { dailyReportId: report.id, revisionNo: { gt: after } },
        orderBy: { revisionNo: "asc" }, take: 20, select: { id: true, revisionNo: true },
      });
      for (const { id, revisionNo } of revisions) {
        after = revisionNo;
        await project(date, id);
      }
      if (revisions.length < 20) break;
    }
    if (!report.currentRevisionId) await project(date);
  }

  async function project(date: string, revision?: string) {
    try {
      console.log(JSON.stringify(await projectReport(date, write, revision)));
    } catch {
      console.error("projection failed", date, revision ?? "legacy");
      process.exitCode = 1;
    }
  }
}
main().finally(() => prisma.$disconnect());
