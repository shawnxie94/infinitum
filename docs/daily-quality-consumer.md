# 日报质量已刊消费映射 v1

读取现有 `GET /api/bot/digest?date=YYYY-MM-DD&includeMarkdown=1&channelLimits=important:30`。参数、缓存和返回形状保持兼容。只需要以下白名单字段。样例见 [脱敏片段](daily-quality-consumer.json)。

| 目标 | 取值与边界 |
| --- | --- |
| reportDate、采集批次 | 根 `date`、`timezone`、`generatedAt`。根时间为响应数据生成时间，消费端另记实际接收时间和完整参数。 |
| channel、期次排名 | `briefing.channels[].id/name`，按 id 取 important，`entries[].rank` 为该频道本次从 1 起的排名。`rankScore` 是分数。覆盖边界读 `totalCount/returnedCount/truncated/limit`。important:30 只限制这一频道。历史重查无法还原原始排名。 |
| 事件、条目 | `entries[].type + id` 为公开键，cluster 指事件簇，single 指单条。簇成员无每条独立 ID，重聚类可能改变事件边界。保留 `title/summary/siteUrl` 和链接证据。 |
| 独立/继承链接 | `entries[].originalLinks[].{title,sourceName,url,publishedAt,inheritedFromParent}`。明确 true 为继承，缺省为未标继承，父链接不可得时无法证明独立。已按规范 URL 去重，可能含早期成员。按现有独立链接规则排除 true，并记录未确认项。 |
| 首次可见 | 从自己连续留存的响应按公开键取最早日期，只代表观察窗口和截断范围内首次见到。updatedAt、链接时间均不能代替。漏采时标未知。 |
| 当日变化 | `entries[].newItemCountOnDate/newSourceCountOnDate` 按上海日界，已知发布时间优先，否则用入库时间，分别为当日条目和按来源 ID 去重的当日来源。single 均为 1。cluster 的 `isFollowUp` 表示有日界前成员。它不证明此前刊登，也不表示有新事实。 |
| 已刊版本 | 仅接受 `dailyReport.exists && dailyReport.status === "published"` 且 date 相同。保留 `dailyReport.{date,title,publishedAt,generatedAt,blocks,sources}`，消费端可对这组字段做内容指纹，留存整份响应的白名单投影。无公开修订号。缓存中的版本与事后重查可能不同。 |
| 正文与来源 | 遍历 `dailyReport.blocks[]`，text 为正文段落，section 按 title 或 blockKey 和位置取 `items[].{title,body,notes,sourceIds}`。每个编号在同一已保存版本内匹配 `dailyReport.sources[].sourceNumber` 的全部行，保留 sourceName/title/url/sectionName/topic/publishedAt。无行保留未解析。数组位置、速览 rank、跨期同号都不可作关联。 |
| 同题异链 | 正文引用与速览独立 URL 匹配是链接证据。仅日报标题或摘要命中单列 mention。日报来源没有公开 clusterId/itemId，不能强行按标题或编号判同一事件。对多条链接、同一事件的新规格、同 URL 后续更新，消费端对比留存的时间、主体、动作、数字和原文证据，标记匹配依据和置信度。缺历史内容时事实增量未知。 |
| 跨日与权限 | 消费端按过去实际留存的已刊日期、版本和来源作对照，可算已观察来源名差集。仅后台可核对生成时簇、条目、精确剔除与审核链。旧响应的 excludedRecentDuplicates 只是局部过滤摘要，可能带兼容默认值，不纳入交换或评价。不得转交候选、排除材料、私有 ID 或模型数据。 |

局部受控导出使用 `node_modules/.bin/tsx scripts/export-daily-public.ts YYYY-MM-DD`。仅在有权读取的本地库生成已刊分节及正文引用的来源，去掉 URL 查询和片段，拒绝带用户信息的链接。该导出不能用于区分只靠查询参数区分的文章。公开 digest 保持原状。没有公开授权时停止远程获取。
