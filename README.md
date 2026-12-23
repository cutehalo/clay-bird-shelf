# 鸟羽集 · 鸟类粘土收藏架（Web 纯静态版）

纯静态 HTML + CSS + HTML5 Canvas 实现，零后端依赖，可直接部署到 **GitHub Pages**，电脑与手机浏览器打开即用。

## 目录结构

```text
clay-bird-shelf-web/
├── index.html                  # 主页面
├── style.css                   # 暖宣纸画廊风格样式
├── app.js                      # 核心逻辑（4层防遮挡 Canvas / 9-Slice木架 / 名录解析 / 微调 / 高清导出）
├── assets/
│   ├── shelf_unit.jpg          # 单层橡木展架贴图（9-Slice 无限堆叠）
│   └── favicon.ico             # 网站图标
├── models/
│   └── 仓鸮.webp               # 预置粘土模型目录（放入你压缩好的 WebP / PNG 模型）
├── data/
│   ├── models_manifest.json    # 模型索引与预计算底座信息（由脚本自动生成）
│   ├── clay_offsets.json       # 每只模型的位置与缩放微调默认配置（与桌面版格式完全通用！）
│   └── sticker_aliases.json    # 中/英文/拉丁学名映射表（用于智能匹配名录）
├── scripts/
│   └── build_manifest.py       # 扫描 models/ 自动生成 models_manifest.json
├── update_models.bat           # Windows 双击一键更新模型索引
└── .nojekyll                   # 跳过 GitHub Pages Jekyll 构建，加快静态加载
```

## 放入你的粘土模型库（仅需 2 步）

1. 将桌面版批量优化生成的 **256×256 或 512×512 透明 WebP**（或 PNG）放入 `models/` 文件夹；
   - 如果你之前在桌面版调过位置，直接把桌面版的 `clay_offsets.json` 覆盖复制到 `data/clay_offsets.json` 即可完全沿用！
2. 双击运行 **`update_models.bat`**（或在终端执行 `python scripts/build_manifest.py`），自动更新 `data/models_manifest.json`。

## 本地预览

由于浏览器安全策略限制 `file://` 直接读取本地 JSON，本地预览请启动任意静态 HTTP 服务（在项目根目录执行）：

```powershell
python -m http.server 8080
```

然后浏览器打开 `http://localhost:8080` 即可。

## 部署到 GitHub Pages

1. 在 GitHub 上新建一个仓库（例如 `clay-bird-shelf`），把本文件夹全部文件推送到 `main` 分支；
2. 打开仓库页面 → **Settings** → **Pages**；
3. 在 **Build and deployment** 中选择 **Deploy from a branch** → Branch 选 **`main`**、目录选 **`/ (root)`** → 点击 **Save**；
4. 等待约 1 分钟，即可通过 `https://<你的用户名>.github.io/<仓库名>/` 随时访问与分享！

## 在线微调并同步默认 `clay_offsets.json`

- 在网页中开启 **「位置微调模式」** 调好每个鸟种的位置和缩放后，改动会自动保存在当前浏览器 `localStorage`；
- 点击底部精调栏里的 **「导出 clay_offsets.json」**，将下载的文件替换仓库里的 `data/clay_offsets.json` 并推送，即可成为所有访客看到的默认精准对齐效果！
