# DSH 配套上下文与配置说明 (`dsh-config/`)

本目录保存与当前运行版 `dsh-genui-a2ui@0.5.18-dec14.1` 配套的全部 DeepSeek Harness 上下文规范与配置模板，确保任何人在新机器上安装后，**触发策略、审批交互、防误触规范、默认开关与不超时行为**均与实机环境完全一致。

## 文件清单

| 文件 | 目标位置 | 作用 |
|---|---|---|
| `AGENTS.a2ui.md` | 追加到 `~/.dsh/AGENTS.md` | 用户级 AGY 全量视觉交互规范（与插件内置系统提示词相互呼应，覆盖多模型/多场景） |
| `cordis.patch.yml.example` | 合并到 `~/.dsh/profiles/<profile>/cordis.patch.yml` | 显式锁定 `defaultEnabled: true` 与 `askTimeoutDisabled: true`（插件内置 `cordis.patch.yml` 亦已设为相同默认值） |
| `profile.package.json.example` | 参考合并到 `~/.dsh/profiles/<profile>/package.json` | 展示 `dependencies` 与 `dsh.profile.bundles` 的注册方式 |
| `dsh-genui-a2ui-state.json.example` | `~/.dsh/dsh-genui-a2ui-state.json` | 持久化默认开启状态，跨 Host 重启保留 |
| `install-dsh-a2ui.sh` | 直接在仓库根目录运行 | 一键构建、打包 `.tgz`、写入 `~/.dsh/plugin-packages/`、安装到指定 profile，并可选同步 `~/.dsh/AGENTS.md`（自动备份） |

## 推荐安装与验收步骤

> 安全建议：首次安装或升级时，优先在外部 Web 端（`--profile web`）实测通过，再部署到 `desktop` profile。

```bash
# 1. 先在 web profile 构建、打包并同步上下文规则
bash dsh-config/install-dsh-a2ui.sh --profile web --sync-agents

# 2. 启动外部 Web 端验证：确认 A2UI 卡片、a2ui_ask 审批卡与大图灯箱均正常
dsh web

# 3. 确认无报错后，再部署到 desktop profile
bash dsh-config/install-dsh-a2ui.sh --profile desktop --sync-agents
```

## 手动配置方式

如果你不希望运行脚本，也可以手动完成以下 3 步：

1. **构建并打包插件**
   ```bash
   npm ci && npm run build && npm pack --pack-destination ~/.dsh/plugin-packages
   ```
2. **安装到目标 DSH profile**
   ```bash
   dsh plugin --profile web add ~/.dsh/plugin-packages/dsh-genui-a2ui-0.5.18-dec14.1.tgz
   # 验证通过后再装到 desktop：
   # dsh plugin --profile desktop add ~/.dsh/plugin-packages/dsh-genui-a2ui-0.5.18-dec14.1.tgz
   ```
   确认 `~/.dsh/profiles/<profile>/cordis.patch.yml` 中 `a2ui` 条目启用以下配置（默认已由插件 `cordis.patch.yml` 自动注入）：
   ```yaml
   - id: a2ui
     name: dsh-genui-a2ui
     config:
       defaultEnabled: true
       askTimeoutDisabled: true
   ```
3. **同步全局上下文规范**
   将 `dsh-config/AGENTS.a2ui.md` 的内容追加到 `~/.dsh/AGENTS.md`（若尚未包含 `## DSH A2UI 主动呈现偏好` 章节），并确保 `~/.dsh/dsh-genui-a2ui-state.json` 为：
   ```json
   {
     "defaultEnabled": true
   }
   ```
