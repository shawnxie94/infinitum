# Infinitum 发布清单（按变更风险分级）

适用 staging / production 版本化发布。本地 Docker 快速部署沿用 [README](../README.md) 的快速开始步骤，不套用正式发布记录。生产 SSH、compose 路径和主机资源数值留在个人运维 runbook（`.agent/project-profile/production-release-runbook.md`，不写回业务仓）；本清单定义仓库侧的风险分级、合并审批/记录与最小证据。

## 1. 风险分级

| 级别 | 变更类型 | 发布流程 | 验证与备份 | 观察与回退 |
|---|---|---|---|---|
| L0 | 仅文档、注释、模板，无运行时代码变更 | 不进入生产发布流程：不建 tag、不打包、不部署、不写发布记录 | 仅代码审查与仓库检查 | 不适用 |
| L1 | 普通代码修复，无 schema / 索引 / 数据变更 | CI/测试绿 → 核对镜像 tag 与 digest → 发布 → 冒烟 | 关键接口与页面冒烟；无需全量数据库备份 | 等待一次自然健康探测或短暂观察，不设固定 30 分钟；回退到上一可用镜像 tag |
| L2 | schema / 索引变更，且升级幂等、可逆 | 在 L1 基础上增加升级前检查 | 确认磁盘/数据卷余量；验证 `scripts/setup-sqlite.mjs` 升级幂等；核对新增/改动查询的执行计划；沿用现有可用备份（保留期内且完整性校验通过），不默认新做全量库备份 | 同 L1 观察；镜像回退，必要时使用已验证的现有备份 |
| L3 | 数据迁移、不可逆变更或高风险变更（破坏性 schema、历史数据重写、批量回填、索引 rebuild 窗口等） | 在 L2 基础上发布前人工确认版本与方案 | 新做全量备份并校验 `PRAGMA integrity_check=ok` 与行数；核对回退版本与恢复步骤，完成回退演练或演练验证 | 较长观察窗口：至少覆盖一个完整定时/摄入周期或 30 分钟，取更长者；按演练路径回退 |

判定补充：

- L2 只要包含不可逆操作（如 `DROP TABLE`、删除或重写历史数据），直接升级为 L3，不得以“已有旧备份”跳过发布前全量备份。
- L2 沿用现有备份时，必须确认备份仍在保留期、完整性校验通过，且覆盖本次升级前的数据状态；不满足则按 L3 新做全量备份。
- 改动面涉及聚类/匹配/合并逻辑时，按个人 runbook 的聚合基线回归门执行；这属于检查项，不改变风险分级。

## 2. 合并审批与记录

- 一次派工授权覆盖“预检 → 发布 → 验证”，不拆成多轮审批。仅以下情况需要人工确认一次：版本号无法按规则唯一确定、L3 高风险变更、首版或转正式版。
- 版本号按规则自动递增：沿用最近已发布 tag，预发布 `vX.Y.Z-rcN` 自动取 `N+1`；递增结果在仓库与镜像仓库均未被占用才可使用，不覆盖已有 tag。`package.json` 版本号不作为唯一依据，以已发布 tag 和发布记录为准。
- 只保留一份最小发布证据：`.agent/releases/<env>-<version>-release-result.yaml`（`.agent/` 已 gitignore）。记录版本/镜像 digest、commit、检查结果、冒烟结果、回退版本即可，不再分别维护重复的 quality-gate / approval / release-result 多份人工记录。
- 若所用发布通道仍需 `release_contract.py` 的 quality-gate 文件作为机器校验输入，直接从同一份检查结果生成最小 gate 快照，不新增审批轮次；最终归档仍以单一 release-result 为准。
- 模板见 [`docs/templates/release-result.yaml`](templates/release-result.yaml)。

## 3. 保留的发布后门槛

分级只删减与风险不相称的固定步骤，以下检查不得省略（L1 及以上）：

- **健康接口与关键页面**：`/api/health`、`/`、`/api/feed`、`/api/feed/rss`、`/daily`、`/api/daily/rss` 返回 200；失败即停止，不继续启用 watchdog 或宣告完成。
- **容器状态**：`app` 与 `worker` 均为 running，初始重启次数为 0，日志无新增 FATAL / OOM / 迁移失败标记。
- **资源护栏与内存**：重建后核对 app/worker 的 `mem_limit`、`memswap_limit`、`oom_score_adj` 与发布前基线一致（生产当前值与仓库 compose 护栏均不得降低），确认无 OOM。
- **watchdog**：发布期间停用，验证通过后再启用，并确认 timer 为 active 且 enabled；等待一次自然健康探测通过，避免预热门槛只凭首页 200 就跳过其他检查。
- **回退**：发布前记录可用的回退版本；L1/L2 无不可逆 schema 变更时按镜像 tag 回退，L3 或含不可逆变更时按已验证备份执行镜像回退 + 数据库恢复。回退后复验上述健康/页面/watchdog 门槛；禁止执行 `docker compose down -v`、删除数据卷或清理现有备份。
