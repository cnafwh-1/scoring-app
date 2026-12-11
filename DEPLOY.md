# 公网部署指南（免费方案）

本应用已改造为可部署到免费云平台。**部署后你会得到一个固定网址，任何专家在任何电脑或手机上打开都能打分**，后台汇总排名照常使用。

> 为什么需要云数据库？免费云平台（Render 等）的服务器文件系统是临时的，重启后本地文件会丢失。因此评分数据必须存到云端数据库。本方案用 **Supabase 免费层** 持久化数据，服务端只需内置模块（无需安装任何依赖）。

---

## 整体流程

1. 注册 GitHub，把代码传上去（免费）
2. 注册 Supabase，创建免费数据库，建一张表（免费）
3. 注册 Render，导入 GitHub 项目并配置环境变量（免费）
4. 得到公网网址，把**专家端网址**发给专家

预计耗时约 15–20 分钟。全程无需信用卡（免费层即可）。

---

## 第 1 步：把代码上传到 GitHub

1. 注册并登录 [GitHub](https://github.com)。
2. 点击右上角 `+` → `New repository`，仓库名随便填（如 `scoring-app`），选择 **Public**，点击 `Create repository`。
3. 在本机打开命令行，进入本项目目录，依次执行（把 `你的用户名` 换成你的 GitHub 用户名）：

   ```bash
   cd scoring-app
   git init
   git add .
   git commit -m "init"
   git branch -M main
   git remote add origin https://github.com/你的用户名/scoring-app.git
   git push -u origin main
   ```

   > 若提示输入用户名/密码，密码处需填 GitHub **Personal Access Token**（在 GitHub → Settings → Developer settings → Personal access tokens 生成，勾选 `repo` 权限），而不是登录密码。

---

## 第 2 步：创建 Supabase 免费数据库

1. 注册并登录 [Supabase](https://supabase.com)，点击 `New project`。
2. 填写项目名、数据库密码（自己设一个并记住），区域选 `Singapore`（离国内较近），点击创建，等待约 1–2 分钟初始化完成。
3. 进入项目后，点击左侧 **SQL Editor** → `New query`，粘贴以下 SQL 并点击 `Run`：

   ```sql
   create table if not exists app_state (
     id text primary key,
     data jsonb not null
   );
   ```

4. 点击左侧 **Project Settings**（齿轮图标）→ **API**，记下两个值：
   - `Project URL`（形如 `https://abcdefgh.supabase.co`）
   - `service_role` 密钥（在 `Project API keys` 区域，点击 Reveal 复制）

   > 注意：用 `service_role` 密钥（不是 anon），因为它有写入权限。这个密钥只填在服务器端环境变量里，不会暴露给专家。

---

## 第 3 步：部署到 Render

1. 注册并登录 [Render](https://render.com)（可用 GitHub 账号直接登录，顺便授权）。
2. 进入 Dashboard，点击 `New` → `Blueprint`，选择刚才的 GitHub 仓库，Render 会自动识别项目里的 `render.yaml`。
3. 填写服务信息：
   - `SUPABASE_URL`：填第 2 步的 `Project URL`
   - `SUPABASE_KEY`：填第 2 步的 `service_role` 密钥
   - `ADMIN_PASSWORD`：填一个后台管理密码（务必修改，不要用默认值）
4. 点击 `Apply`，等待部署完成（约 2–5 分钟）。状态变为 **Live** 即成功。

   > 如果不用 Blueprint，也可以手动：`New` → `Web Service` → 选仓库 → Runtime 选 `Node` → Build Command 填 `npm install` → Start Command 填 `npm start` → 在 Environment 里添加上面 3 个变量。

---

## 第 4 步：拿到网址并使用

部署成功后，Render 会显示一个固定网址，形如：

```
https://scoring-app.onrender.com
```

两个入口：

- **专家端（发给专家）**：`https://scoring-app.onrender.com/`
- **后台端（自己用）**：`https://scoring-app.onrender.com/admin.html`

后台登录密码就是第 3 步设置的 `ADMIN_PASSWORD`。

> 提示：Render 免费层在 15 分钟无人访问后会自动休眠，第一次访问可能需要等待几秒唤醒。正式评审期间略有访问即可保持唤醒。

---

## 在后台使用前必做

1. 用后台端网址登录。
2. 点击顶部 **访问地址**，填入Render给你的公网根地址（如 `https://scoring-app.onrender.com`）。这样生成的二维码才会指向公网专家端，专家扫码即可进入。
3. 新建项目 → 添加候选人 → 设置专家数量和登录码 → 生成二维码分发给专家。

---

## 常见问题

- **专家打分后数据会丢吗？** 不会。数据存在 Supabase 免费数据库，服务器重启也不丢。
- **免费层够用吗？** Supabase 免费层（500MB 数据库）和 Render 免费层对中小型评审完全够用。
- **想换管理密码？** 登录后点顶部「修改密码」，立即生效并持久化。
- **本地开发怎么跑？** 不配 `SUPABASE_URL/SUPABASE_KEY` 时自动使用本地文件 `data/db.json`，直接 `node server.js` 即可。
