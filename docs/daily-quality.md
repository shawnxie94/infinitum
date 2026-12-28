# 日报质量记录

## 数据边界

后台 `GET /api/admin/quality/daily` 要求管理员会话，禁止共享缓存。保留原有质量接口。公开交换见 [已刊消费映射](daily-quality-consumer.md)。

| view | 参数及返回 |
| --- | --- |
| latest | 按上海日报日期降序取最近一条已刊日期，缺追踪时仍返回该期。无已刊时返回 null。 |
| trend（默认） | days=7 或 30，或 from/to（上海日，双端包含，最多 180 天）。points 为有已刊日报的日聚合，sums 按候选或主题求和，knownDays 为字段有值的期数，missing 为已刊但尚未建索引的期数。runs 为按报告日 entityId 统计的任务状态、实际调用总数，outcomes 是无成稿追踪记录的分组，两者不可相加。 |
| runs | date 必填。按 id 倒序分页列出修订和未成稿记录，current 是当前版本键。 |
| day | date，默认当前，可指定 runs 返回的 id。effective 表示当前已刊。totals 给出指标，metadata 给出生成和审计信息，task 按任务记录返回耗时、各阶段实际模型及用量来源。 |
| candidates / crossDay | date，可指定 id。后者限定历史匹配、疑似跟进及历史决策。q 搜标题，stage、citation、suggested、clusterId、itemId、number 精确过滤，minRelevance 为最低相关分。review=1 筛 ≥90 且确认未引用，low=1 筛已引用且 <60。默认 ordinal 升序，sort=relevance 按相关分和 ordinal 降序。 |

列表用 page（从 1 开始）和 pageSize（默认 25，上限 100）。跨期只比较稳定的簇和条目标识，number 只标识本期快照内的候选。原始顺序为 poolRank，snapshotRank 为通过过滤及配额采样后的数组位置。ordinal 是分页序号。查询只对本页解析候选证据。趋势按日读取小型统计，不读取明细和检查点。

## 指标

- 已刊按 daily_reports 的状态和当前修订取一次。无修订的历史报告用报告键。恢复、撤回、再发布立即按当前指针生效。失败、取消和跳过单独记入运行记录，同一任务多次失败或跳过覆盖其未成稿记录。部分成稿在正式发布前只可查详情。生成与任务之间可能有多次尝试，实际调用不等于成稿数。
- 从事件速览上游已排好序的返回集开始。no_daily_evidence 为无法形成当日证据的条目，pool 为成功转换的候选。legacy_daily_report 仅代表旧查询已经截取的池。current_duplicate 和 recent_duplicate 后剩 beforeSampling，未采样为 unsampled，进入快照为 sampled。旧数组缺失的池和配额不可反推。
- assessed 为有判定的候选，assess_duplicate 优先于 assess_rejected，passed 为有完整判断时的通过数。plan_unselected 仅指通过且未在 PLAN 审计中提名，不能解释动机。nominated 计候选，分栏 nominated/retained 计主题，section_cut 是超过栏目上限的部分，global_cut 是栏内符合上限但被总量裁掉的部分，证据不足为 cut_unknown。write_omitted 为有修复后移除记录的主题对应候选。候选最终阶段 retained 表示规划保留且不属于前述移除、裁剪、判重等分支，也没有命中正文编号。引用可核时显示“保留未引用”，否则显示“保留 · 引用未知”。该数不能由分栏保留主题数减实际主题数得到。stage_* 是候选最终所处阶段，不能和正交指标相加。
- topics 按正文条目，cited 按正文 sourceIds 去重，linked 按至少一条对应来源行的被引用编号，missingSource 为已引用但没有对应行的编号，sources 按来源记录行数。citation 为 linked、missing_source、not_cited 或 unknown。单号能对应多行，合题能对应多号。缺行不撤销正文引用。存在无编号主题或无法映射到候选的编号时，覆盖标未知并列出数量。
- top、hot、low 是 [分子, 分母]。前十为快照前 min(10, sampled) 个候选的正文命中数。热点为通过且 ≥90、建议 hot-topics 的候选被任意栏目引用数。低相关为有分数的已刊候选中 <60 的数量，60 是本监控口径，独立于模板准入分。跨期先加分子分母，分母为零不出比率。高分未选仅供复核。breakdown 的 supply 按通过候选建议栏目，min/recommended/suggested/actual/max 按主题。历史缺失为 null 或缺键。
- history.matches 保留按已刊主题名、同簇或同条目找到的对照，可能不唯一。generation 表示当次历史输入，published_subset 只取前七天目前仍已刊、生成及发布时间均不晚于原稿的可核对记录，snapshot_only 仅有快照。均不重新执行去重算法。todayDistinct 是当日来源数，addedEvidenceSources 是当日证据样本相对于匹配历史行的来源名差集，受最多三条当日证据、同名来源及历史引用范围影响。factIncrement 未经核验固定为 null。摘要摘录最多 480 字符。配置只保留安全参数及指纹，调用和 token 区分实测、估计及混合，费用未知。
- 后台详情随任务生命周期可能先于最终耗时、模型用量落库。历史任务过期后仅使用修订中可证实的部分。新记录的 pool 为最终生成调用实际取得的输入，分阶段任务会在各调用重新读取候选，不能推定早期调用的未采样池完全一致。仅恢复既有稿件审核时不拿本次重查排名补旧稿。

## 初始化、回算与回退

先用 `npm run prisma:generate`、`npm run schema:generate` 生成客户端和快照。在目标明确的隔离环境执行 `node scripts/setup-sqlite.mjs <db-path>`，沿用幂等建表建索引。启动不自动回填，不使用 reset。

```sh
DATABASE_URL=file:/absolute/path/test.db node_modules/.bin/tsx scripts/backfill-daily-quality.ts 2026-12-12 2026-12-27
DATABASE_URL=file:/absolute/path/test.db node_modules/.bin/tsx scripts/backfill-daily-quality.ts 2026-12-12 2026-12-27 --write
```

按日、每批最多 20 个修订键逐个处理。默认 dry-run，写入在单版本事务内替换摘要和候选。失败可按日期重试。失败和取消的旧任务只补缺失记录，不能由成功状态推定跳过。日报落库后单独写质量记录，异常打印 daily-quality 警告，不回滚日报。检查 missing、任务状态和单期追踪。旧快照损坏或不能核对时保留缺失，禁止用现有配置补齐。

回退应用及对应 Prisma 客户端即可，保留两张新增表及索引，旧代码忽略快照新增字段。无需删除表、还原整库或改发布状态。重新启用时执行幂等初始化和区间回算。

## 管理后台

从监控 → 日报质量或日报列表的管理员入口打开。直达地址为 `/admin?tab=monitoring&section=quality`。页面默认打开最近已刊日，指定日期优先。优先列出通过评估、建议热点且相关分 ≥90 的未引用候选，没有时看前十未选，引用无法核对则展示全部。可随时切换全部或展开筛选。趋势支持 `days=7|30` 或 `from/to`，`metric=top|hot|low|topics`。单日与跨日分别用 `view=day|crossDay` 和 `date`，可选 `id` 固定修订。筛选、搜索、排序和页码随 URL 保留。候选请求使用详情返回的版本键，避免切换修订后混用编号。

- 候选接口补充 `top=1`（快照位置 ≤10）、`hot=1`（通过评估且建议热点、相关分 ≥90）、`cited=1`（含引用缺来源行）。可与标题、阶段及引用状态组合。池内频道名次按记录的候选池顺序分频道计数，仅新投影或重新回算可用，不能还原未入池条目在源频道的名次。
- 趋势的耗时取已刊版本关联任务起止时间，调用总量按区间内生成任务统计。配置对比仅限相邻已刊点均有记录的字段。指纹变化只表明配置有差异。覆盖率衡量选稿行为，不能推断读者体验。
- 历史链接打开该日期当前可见的正文，复核以追踪保存的历史摘录为准。历史输入窗口外的报道不能直接判为漏去重。

- 评估判重率仅纳入已评估数等于快照候选数且有评估重复数的已刊版本，按重复候选合计除以已评估候选合计。旧快照仅有排除清单时跳过，采样前判重另列。审核重试按每期审核尝试扣除首次后合计，写作重试与修复分别取原始记录。缺失不补零。
- 已刊 Token 用量优先取关联任务的分阶段统计，无法核对时回退到生成快照。仅计有实际调用总数、阶段调用合计一致、各调用阶段均有 Token 数的记录。按实测、估计、混合及来源未知分别展示，任务和快照不重复相加。

单日和跨日列表点击新闻或按 Enter 查看证据，关闭弹窗返回原行。跨日先对读两期事实，再核对历史来源与日期。生成详情按选稿流程、分栏、运行与用量切换，修订记录只在打开时分页请求。趋势图下的分栏、判重与审核和运行用量也从弹窗查阅。
