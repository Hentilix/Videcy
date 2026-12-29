# Videcy 跨订阅协作实施与复验

按[会话分支设计](../specs/2026-12-29-session-branch-design.md)在当前工作区依次执行。测试只向本地后端发消息，使用临时数据库。

- [ ] 在 tests/server.test.ts 验证 PATCH、单轮后端切换、插件改路由和短路。修复 store.updateSession、kernel.runTurn 和 app.ts 的模型选择与回复来源，复跑 bun test tests/server.test.ts。
- [ ] 在 tests/store.test.ts 固定时间戳，验证 branchSession(parentId, messageId, backendId) 复制前缀及回滚。用 SQLite 事务和独立来源表兼容既有库，复跑 bun test tests/store.test.ts。
- [ ] 在 tests/server.test.ts 验证 POST /api/sessions/:id/branch 的参数、归属、未完成消息、并发和实际接力。将来源透传给 RunRequest，复跑 bun test。
- [ ] 在 src/web/App.tsx 中按会话保留草稿，展示历史范围、分支来源和带回操作。浏览器检查分支前后的请求数、草稿、刷新、父会话删除和窄屏。
- [ ] 通过本地插件注册可选预设，复用现有 hooks。验证热重载后移除旧预设、不会静默切换订阅。
- [ ] 执行 bun run typecheck && bun test && bun run build，检查预览。
