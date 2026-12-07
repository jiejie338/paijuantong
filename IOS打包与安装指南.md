# 拍卷通 · 苹果安装包（.ipa）云端打包与安装指南

本项目已集成 **Capacitor 7 iOS 原生工程**、中文权限声明、1024×1024 高清图标、原生网络层（`CapacitorHttp`，彻底免除跨域问题）和系统分享导出，无需 Mac 电脑，通过 **GitHub Actions 免费 macOS 构建机** 即可一键生成 `.ipa` 安装包。

---

## 第一步：把项目上传到 GitHub（只需做一次）

1. 登录 [GitHub](https://github.com)，右上角点 **+** → **New repository**，新建一个仓库（例如 `paijuantong`，公开或私有都可以；公开仓库免费分钟数无上限）。
2. 在 Windows 打开终端（PowerShell），执行：

```powershell
cd C:\Users\huashuo\.gemini\antigravity\scratch\ai-exam-grader
git init
git add .
git commit -m "init: 拍卷通 iOS 工程"
git branch -M main
git remote add origin https://github.com/你的用户名/paijuantong.git
git push -u origin main
```

---

## 第二步：云端自动生成并下载 `.ipa`

1. 代码推上去后，打开 GitHub 仓库顶部的 **Actions** 标签页。
2. 会自动看到一条名为 **Build iOS IPA** 的任务正在运行（约 4~6 分钟）；也可以随时点左侧 **Build iOS IPA → Run workflow** 手动重新打包。
3. 任务变绿（完成）后点进去，滑到页面最下方 **Artifacts**，点击 **`PaiJuanTong-iOS-unsigned-ipa`** 下载压缩包，解压后即得到：
   `PaiJuanTong-iOS-unsigned.ipa`

> 如果推送版本标签（例如 `git tag v1.0.0 && git push origin v1.0.0`），还会自动在仓库右侧 **Releases** 页面生成正式下载页。

---

## 第三步：把 `.ipa` 安装到 iPhone

### 方式 A：Sideloadly（Windows 电脑 + 数据线，免费、最简单）

1. 在 Windows 下载安装 [Sideloadly](https://sideloadly.io/)（如未装过 iTunes，按官网提示安装非微软商店版 iTunes 与 iCloud）。
2. 用数据线把 iPhone 连到电脑，手机上点“信任此电脑”。
3. 打开 Sideloadly：
   - 把下载好的 **`PaiJuanTong-iOS-unsigned.ipa`** 拖进去；
   - 填写你的普通 Apple ID；
   - 点击 **Start**，按提示输入密码与双重验证码，约 30 秒安装完成。
4. 在 iPhone 上开启信任：
   - **设置 → 通用 → VPN 与设备管理** → 点你的 Apple ID → **信任**；
   - 若提示需要开启“开发者模式”：**设置 → 隐私与安全性 → 开发者模式** → 开启并重启手机。
5. 之后桌面上就会出现 **「拍卷通」** 图标，打开即可直接调用后置摄像头自动锁纸连拍！

> **说明**：免费个人 Apple ID 签名的 App 有效期为 **7 天**，到期后重新点一次 Start 续签即可（手机里的试卷和成绩数据不会丢失）；若勾上 Sideloadly 的 **Wi-Fi 自动续签**，连同一 Wi-Fi 时可自动续期。

### 方式 B：AltStore / 爱思助手 / 苹果开发者账号（TestFlight）

- **AltStore**（https://altstore.io/）：同样免费，装好后连同一 Wi-Fi 自动后台续签。
- **有 \$99/年苹果开发者账号或 Mac 电脑**：用 Xcode 打开 `ios/App/App.xcworkspace`，选择你的 Team 签名后直接真机运行或上传 TestFlight，长期有效无需 7 天续签。

---

## 以后修改代码后怎么更新

改完网页代码后直接推到 GitHub：
```powershell
git add .
git commit -m "update"
git push
```
GitHub Actions 会自动重新打包出最新的 `.ipa`。
