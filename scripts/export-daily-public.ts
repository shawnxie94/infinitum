import { normalizeDailyReportDate } from "@/lib/daily-report/date";
import { getDailyReportByDate } from "@/lib/daily-report/repository";
import { publicDailyMapping } from "@/lib/daily-report/export";
import { prisma } from "@/lib/db";

async function main() {
  const report = await getDailyReportByDate(normalizeDailyReportDate(process.argv[2] ?? ""), false);
  if (!report) throw new Error("无公开日报");
  console.log(JSON.stringify(publicDailyMapping(report)));
}

main().finally(() => prisma.$disconnect());
