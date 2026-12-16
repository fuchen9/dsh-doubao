# dsh-doubao · DSH 内置豆包浏览器

在 DSH 右侧栏里**内嵌一个真实的豆包浏览器**：可以直接在面板里点、滚、打字，登录一次之后**登录态永久记住**，
生成的图片可以**一键存到工作区**，并且我（Agent）能用工具直接把图画出来、把图读进对话。

面板背后不是 iframe，也不是 DSH 自带侧栏浏览器（那个用的是内存 partition，重启必掉登录）。
这里用的是**独立 Edge 实例 + 独立持久化 user-data-dir + CDP 远程调试**：窗口藏在屏幕外，
画面按帧推送到 DSH，鼠标键盘反向回放到 Edge。所以你看到的是"内嵌"，用起来的是"真浏览器"。

---

## 一、面板怎么用

1. 右侧栏点「豆包」标签（或点侧栏里的 🌐 图标）打开面板。
2. 顶栏从左到右：状态胶囊（`● 已登录` / `● 未登录` / `● 未启动`）、当前页面标题、四个图标按钮。
   没启动时这里只有一个「启动」按钮。

| 图标 | 作用 |
| --- | --- |
| ⬇ | 存图：把页面上当前所有图片抓下来存到本地（不带参数时存到 `~/doubao-images`） |
| ↻ | 刷新：重新加载 `https://www.doubao.com/chat/` |
| ⧉ | 重开：在桌面弹出一个可见的 Edge 窗口（登录态保留，因为 cookie 在 profile 里） |
| ✕ | 关闭：关掉后台 Edge 进程（登录态同样保留） |

3. 画面区会按面板实际尺寸自动重排（不再有灰边和拉伸糊图）；面板底部有一行灰字提示操作方式。
4. 面板里**直接用鼠标和键盘**：点输入框、打字、回车发送、滚轮翻页都行。
   第一次会看到豆包要求登录 —— 在面板里扫码/手机号登录一次，之后永远不用再登。

> 中文输入走的是输入法事件转发，个别输入法在极快连打时可能丢字，慢一点就正常。

---

## 二、我能做的（Agent 工具）

插件注册了 6 个工具，你直接跟我说「画一张 XX」就会走 `doubao_ask`：

| 工具 | 说明 |
| --- | --- |
| `doubao_ask` | 发一句提示词给豆包，等图出来，下载到本地并返回路径（默认等 120 秒） |
| `doubao_images` | 把当前对话里已生成的图批量拉下来（`limit` 控制张数） |
| `doubao_open` | 启动/复用后台浏览器并打开指定 URL |
| `doubao_status` | 看浏览器、页面、登录态、已存图数量 |
| `doubao_screenshot` | 给当前页面截图（可整页）并返回路径 |
| `doubao_close` | 关掉后台浏览器 |

生成的图默认落在**当前会话工作区**的 `doubao-images/`，可以用 `saveDir` 指定别处：

```text
doubao_ask { prompt: "画一只戴墨镜的柴犬，水彩风", saveDir: "D:\\设计\\doubao-images" }
```

返回的绝对路径我随后就能直接读进对话（`read_image`），所以「DSH 直接读取生成图」这条是通的。

---

## 三、登录为什么能记住

- 所有 cookie / localStorage / 登录 token 都在 **`%USERPROFILE%\.dsh\doubao-browser\profile`** 这个真实 Chrome profile 目录里。
- 面板里的操作 = 真实 Edge 里的操作，所以登录一次就等于在真正的浏览器里登录了一次。
- 关掉 DSH、重启电脑都不会掉登录；只有主动删掉上面那个目录才会重新登录。
- 想换账号：面板里点「重开」→ 豆包右上角头像 → 退出登录，再登另一个号。

---

## 四、环境变量（可选）

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_DOUBAO_CDP_PORT` | `9333` | 调试端口，被占用时改一个 |
| `DSH_DOUBAO_PROFILE` | `~/.dsh/doubao-browser/profile` | 持久化登录数据的目录 |
| `DSH_DOUBAO_IMAGES` | `~/.dsh/doubao-browser/images` | 兜底存图目录 |
| `DSH_DOUBAO_URL` | `https://www.doubao.com/chat/` | 起始页 |

日志在 `%USERPROFILE%\.dsh\doubao-browser\plugin.log`（超过 512 KB 自动清空）。

---

## 五、文件结构

```text
dsh-doubao/
├─ package.json          dsh.bundle.patch + dsh.client 声明
├─ cordis.patch.yml      往插件列表里插入自己
├─ lib/index.js          host 半边：CDP 客户端、Edge 生命周期、6 个工具、/api/doubao/* 路由、SSE 推帧
├─ lib/client.js         client 半边：右侧栏「豆包」面板（画面 + 鼠标键盘转发 + 工具栏）
└─ README.md
```

宿主服务端注册了 10 条路由（都用 `auth: "required"`，靠 DSH 的 `dsh-auth-*` cookie 判权）：
`state / stream / launch / close / input / viewport / navigate / prompt / harvest / screenshot`。

---

## 六、排错

- **面板一直「正在连接画面…」**：后台 Edge 没起来或端口被占。点「重开」；仍不行就看日志里有没有 `CDP 端口 9333 未就绪`。
- **改了插件代码不生效**：DSH 的热重载只是重新执行 `apply()`，旧进程里已注册的 HTTP 路由不会被回收（会打印 `route skipped ... duplicate exact route`）。
  改完代码后**重启一次 DSH** 即可干净加载。
- **图下载失败**：豆包的图走 `byteimg` CDN，偶尔会拒绝。工具会自动重试页面内 `fetch` 与 network 两条路径，仍失败就点面板「存图」手动补一次。
- **想彻底重置**：删掉 `%USERPROFILE%\.dsh\doubao-browser\profile` 目录（会掉登录）。

---

## 七、安装 / 卸载

已装好的话不用管。重装：

```text
plugin_manager { action: "install_bundle", target: "D:/dsh-plugins/dsh-doubao" }
plugin_manager { action: "set_plugin", target: "include:dsh-doubao", enabled: true }
```

卸载：`plugin_manager { action: "remove_bundle", target: "dsh-doubao" }`（profile 目录不会删，方便以后重装继续用登录态）。
