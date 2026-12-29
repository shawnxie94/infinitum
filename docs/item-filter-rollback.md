# 停服回退至 rc7 与再升级

适用范围为新版 `82e01c7a033cafaa5d70fab369e775c54c3566a9` 和原版 rc7 `6a7fd6e5a50f8210fc1f9c5e172582b2d4057c4a`。rc7 初始化会先读取所有提示词类型，即使已停用，`item_filter` 仍会使启动、设置、提示列表和采集配置报枚举错误。

## 操作前

- 停止 Web、worker、调度和其他读写进程，确认没有在途写入。冻结提示词和模型编辑，直到再升级验收完成。工具不检测所有写者，快照之后的写入不会进入副本。
- 确认输入是当前使用的完整 SQLite 库，保留原库及同目录 WAL 等文件和独立一致性备份，禁止单拷主文件。核对初筛条数、默认及启用分布，记录条目、任务、回执基数。勿输出模板、凭据或库内容。
- 在可信、私有、支持硬链接的本地目录操作，预留完整副本及事务日志空间。使用带 FTS5 的 Node ≥22.13 和 sqlite3 CLI，从含本脚本的源码目录运行。输入目录需允许 SQLite 建立 WAL 辅助文件。输出必须是全新路径，不得存在同名文件或残留日志。示例路径均需替换。

## 回退

```sh
node scripts/rollback-item-filter.mjs park /private/db/current.db /private/db/rc7.db
```

只读打开输入，经 SQLite 备份接口生成含已提交 WAL 的一致性快照。在副本事务内把所有初筛行按原字段移入 `infinitum_item_filter_v1`，并在 `infinitum_item_filter_manifest_v1` 保存数量及初筛和关联模型的联合摘要。无配置时记录零条。完整性、外键、枚举、默认冲突、关联与摘要检查通过后才发布单文件副本。输出仅含操作和数量。原库业务行不变。

核对输出数量，在隔离环境对副本执行 rc7 常规 setup（禁止 reset），验证启动钩子、设置、提示列表、采集配置和 Feed，确认初筛不可见。检查文件权限与服务账号，人工切换所有进程到同一副本后再放行。rc7 不会执行初筛，也不理解新版检查点，勿依赖它重放未完成任务。

## 再升级

再次停服。输入必须是 **rc7 最新写入的库**，包括两张隔离表。不要切回回退前的历史库。

```sh
node scripts/rollback-item-filter.mjs restore /private/db/rc7.db /private/db/upgraded.db
sqlite3 -readonly /private/db/upgraded.db "PRAGMA integrity_check; PRAGMA foreign_key_check; SELECT isDefault,isEnabled,count(*) FROM prompt_configs WHERE type='item_filter' GROUP BY 1,2;"
```

恢复在新副本内原样写回 ID、文本、模板、采样参数、标志、时间戳和模型引用，核验后移除两张隔离表。检查完整性返回 ok、外键无行、数量及分布与回退前相符，条目、任务进度和回执与最新 rc7 库一致。执行新版常规 setup，复核启动、设置、初筛选中状态及 Feed，再人工切库。原来启用的配置将重新生效。

## 失败与重试

非零退出时停止切换，保留输入和证据。检查磁盘、权限、WAL、版本、外键及配置冲突。未知类型、重复默认、ID 占用、关联模型变动（含时间戳）、隔离数据缺损或已出现新的初筛行均须先人工核实，禁止覆盖或强行改类型。用同一输入和新输出名重试。对完整已隔离库重复 park 只校验并复制。restore 缺少隔离表会拒绝，防止误用普通库。两张表都丢失时 park 无法区分从未创建的情况，务必对照原始计数和备份。摘要只用于检测意外变化，不提供防篡改保证。

## 脱敏合成验证

两版独立客户端及 setup，覆盖从未创建、停用默认、停用非默认、启用后停用、启用且已处理、双配置。六组 rc7 启动、设置、列表、采集配置、Feed 新增可见条目（1→2）及新版恢复启动通过。初筛和模型全字段相同，普通日报提示仅 updatedAt 随初始化变化。后两组条目与回执各 2→3，任务 2 条、进度 0→1，恢复后逐字段保留。各阶段完整性 ok、外键错误 0。未覆盖 HTTP、UI、真实模型、任务续跑、生产切换或其他版本。

专项测试使用已生成的 schema 快照，运行 `npx --no-install vitest run tests/integration/sqlite-setup.test.ts -t 'offline item_filter'`。
