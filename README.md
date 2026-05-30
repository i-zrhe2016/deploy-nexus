# Deploy Nexus

一个面向 GitHub 仓库的轻量 CI/CD 监控面板。

它会定时轮询指定分支的最新提交；一旦检测到变更，就重新克隆仓库、写入页面里配置的环境变量，并在仓库目录执行 `docker compose up --build -d`。

## 功能

- Web 页面添加和移除监控仓库
- Web 页面可随时编辑已监控仓库的环境变量，并立即重部署
- 支持用户名/密码登录鉴权，未登录时无法访问页面和 API
- 仅支持 GitHub 仓库地址
- 支持填写分支名，默认 `main`
- 首次添加仓库时，必须在页面配置环境变量
- 环境变量按 `.env` 格式填写，并在部署时写入克隆目录下的 `.env`
- 支持输入仓库地址后自动分析仓库配置，并推荐环境变量
- 每 5 秒自动轮询一次远端最新提交
- 检测到新提交后自动执行 Docker Compose 重部署
- 部署成功后可自动把服务地址登记到 `link-deck`
- 页面展示面板公网访问地址，以及各仓库暴露端口对应的公网访问地址
- 页面展示仓库状态、最近提交、最近部署时间、错误信息和系统日志

## 工作方式

1. 在页面中添加 GitHub 仓库、分支和环境变量
2. 服务保存监控配置到内存
3. 后台轮询远端分支最新提交
4. 如果提交发生变化：
   - 先在旧工作目录执行 `docker compose down --remove-orphans`
   - 删除旧工作目录
   - 重新克隆仓库到 `workspaces/<repo-id>`
   - 写入 `.env`
   - 执行 `docker compose up --build -d`
   - 若检测到可用的 `link-deck` 入口，则自动登记部署后的主访问地址

## 运行要求

- Node.js 18+
- Git
- Docker
- Docker Compose Plugin
- 被监控仓库中必须存在可执行的 `docker-compose.yml` 或 `compose.yml`
- 服务器需要能访问 GitHub

## 快速开始

### 1. 安装依赖

```bash
npm install
```

### 2. 启动服务

```bash
npm start
```

默认监听地址：

- `HOST=0.0.0.0`
- `PORT=666`
- 可选: `PUBLIC_BASE_URL=https://your-domain.example.com:666`
- 可选: `PUBLIC_HOST=your-domain.example.com`
- 可选: `AUTH_USERNAME=admin`
- 可选: `AUTH_PASSWORD=请自行设置强密码`
- 可选: `AUTH_SESSION_SECRET=建议单独设置`
- 可选: `LINK_DECK_BASE_URL=https://links.example.com`
- 可选: `LINK_DECK_REPO_URL=i-zrhe2016/link-deck`
- 可选: `LINK_DECK_CATEGORY=Deploy Nexus`
- 可选: `LINK_DECK_TIMEOUT_MS=5000`
- 可选: `LINK_DECK_RETRY_COUNT=3`
- 可选: `AI_ANALYZER_BASE_URL=https://api.openai.com/v1`
- 可选: `AI_ANALYZER_API_KEY=<your-api-key>`
- 可选: `AI_ANALYZER_MODEL=gpt-4.1-mini`
- 可选: `AI_ANALYZER_TIMEOUT_MS=30000`

说明：

- 只要设置了 `AUTH_PASSWORD`，面板和 API 就会强制登录
- 如果 `AUTH_PASSWORD` 为空，则鉴权关闭，行为与之前一致
- `LINK_DECK_BASE_URL` 已设置时，会直接调用该地址下的 `/api/sites`
- `LINK_DECK_BASE_URL` 为空时，会尝试从受监控仓库中找到 `LINK_DECK_REPO_URL` 对应的 `link-deck` 实例
- 自动注册默认只同步每个仓库的主访问地址；若同名同分类条目已存在，会先删除旧地址再写入新地址
- 已设置 `AI_ANALYZER_API_KEY` 时，页面会调用 OpenAI 兼容的 `/v1/chat/completions` 来分析仓库并生成 `.env` 推荐
- 未设置 `AI_ANALYZER_API_KEY` 时，系统仍会自动扫描 `.env.example`、Compose、Dockerfile、README 和源码中的环境变量引用，并给出规则推荐

浏览器访问：

```text
http://127.0.0.1:666
```

如果是远程机器，请用实际 IP，例如：

```text
http://<server-ip>:666
```

### 3. 添加仓库

页面表单需要填写：

- 仓库地址：支持 `owner/repo`、`github.com/owner/repo`、`https://github.com/owner/repo.git`、`git@github.com:owner/repo.git`
- 分支：默认 `main`
- 环境变量：按 `.env` 格式逐行填写

示例：

```env
NODE_ENV=production
PORT=3000
API_BASE_URL=https://api.example.com
```

## 环境变量规则

页面中的环境变量会被校验：

- 每行格式必须是 `KEY=value`
- 支持空行
- 支持注释行 `# comment`
- 支持 `export KEY=value` 形式
- 变量名必须符合 shell 环境变量命名规范
- 不允许重复定义同名变量

部署时，系统只在页面和接口中展示变量名与数量，不回显变量值。

## AI 仓库分析

在“添加仓库”表单中输入仓库地址后，页面会自动尝试分析目标仓库，并把推荐的 `.env` 内容直接回填到文本框。

- 自动扫描 GitHub 仓库的 `.env.example`、Compose 文件、Dockerfile、README 和常见源码文件
- 优先提取仓库里实际引用过的变量名，再生成推荐值
- 对于无法推断的密钥类变量，会保留为空值，例如 `API_KEY=`
- 自动分析不会覆盖你已经手动修改过的变量内容；若想重新生成，可手动点击“AI 分析仓库”
- AI 调用失败时，会自动退回规则扫描结果，不会阻断后续添加仓库

## link-deck 自动注册

如果你已经把 `https://github.com/i-zrhe2016/link-deck` 也交给 Deploy Nexus 管理，那么其他仓库部署成功后会自动尝试注册到这个链接面板。

- 优先使用 `LINK_DECK_BASE_URL` 直连已部署的 `link-deck`
- 若未设置 `LINK_DECK_BASE_URL`，则会在监控列表里查找 `LINK_DECK_REPO_URL`
- 注册时使用仓库主访问地址；默认卡片名称为仓库名，非 `main` 分支会附带分支后缀
- 同步失败不会中断本次部署，但会记录到仓库日志

## 接口

### `GET /api/repos`

返回已配置仓库的简要信息。

### `GET /api/repos/:id`

返回指定仓库的完整编辑信息，包括当前保存的环境变量文本。

### `POST /api/repos`

添加一个新的监控仓库。

请求体示例：

```json
{
  "repoUrl": "owner/repo",
  "branch": "main",
  "envText": "NODE_ENV=production\nPORT=3000"
}
```

### `DELETE /api/repos/:id`

移除一个监控仓库，并删除对应工作目录。

### `PUT /api/repos/:id`

更新指定仓库的环境变量，并立即触发一次重部署。

### `GET /api/status`

返回系统状态、面板公网访问地址、仓库状态和系统日志。

### `GET /api/auth/status`

返回当前鉴权状态和登录信息。

### `POST /api/auth/login`

使用用户名和密码登录，成功后写入会话 Cookie。

### `POST /api/auth/logout`

清除当前登录会话。

### `POST /api/check`

手动触发一次全量检查。

## 安装 Docker

仓库自带一个安装脚本：

```bash
sudo bash scripts/cicd-docker-install.sh
```

适用于常见的 Debian/Ubuntu 和 RHEL/CentOS/Fedora 系发行版。

## 项目结构

```text
.
├── public/                     # 前端静态页面
├── scripts/
│   └── cicd-docker-install.sh  # Docker 安装脚本
├── server.js                   # 服务端入口
├── package.json
└── workspaces/                 # 运行时克隆目录（默认不提交）
```

## 注意事项

- 当前版本的监控配置保存在内存中，服务重启后会丢失
- `workspaces/` 是运行时目录，默认不会提交到 Git
- 当前只支持 GitHub 仓库
- 当前重部署策略是“删目录后重新克隆”，不是增量拉取
- 删除仓库或重新部署前，会先尝试执行一次 `docker compose down --remove-orphans`
- 如果目标仓库的 Docker Compose 配置有问题，部署会直接失败并记录错误
- 如果目标仓库写死了 `container_name`，且机器上已存在同名容器，系统会强制删除旧容器后重试部署
- 公网访问地址会优先使用 `PUBLIC_BASE_URL` / `PUBLIC_HOST`，否则按当前请求主机或公网 IP 自动推断
- 为了支持在线编辑变量，服务端会把当前仓库保存的 `.env` 内容返回给已登录用户
- 页面自动轮询间隔固定为 5 秒

## 常见问题

### 页面显示“首次添加仓库时必须在页面配置环境变量”

这是当前设计要求。添加仓库时必须填写至少一个环境变量。

### 页面显示“无法获取远端分支提交哈希”

通常是以下原因之一：

- 仓库地址不正确
- 分支名不存在
- 服务器无法访问 GitHub
- 目标仓库是私有仓库，但服务器没有对应权限

### 页面显示部署失败

请检查：

- 目标仓库里是否存在可运行的 Compose 文件
- Docker 和 Docker Compose 是否已正确安装
- 页面里填写的环境变量是否满足应用启动要求

## 开发

本项目是一个极简 Express 应用，没有引入数据库，也没有引入前端框架。

本地开发时可直接运行：

```bash
node server.js
```

运行测试：

```bash
npm test
```

## License

MIT
