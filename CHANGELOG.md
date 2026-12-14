# Changelog

## 0.2.0

图像输入（`view` 读图）从"模型只看到一堵 base64"修到"图像真正送达模型"，并解决了坏图导致整个请求 400 的问题。

- 修复：工具返回的图片（如 Copilot 的 `view`）此前被 `JSON.stringify` 成原始字节塞进 `tool` 消息，模型只能看到 base64 而无法看图；现在提取出来，作为紧随工具结果之后的 `user` 消息以 `image_url` 重新发送（`tool` 消息本身按 OpenAI 协议只能放文本）
- 图片识别不再依赖 `instanceof`：按 `mimeType` + `data` 的结构判断，兼容 `LanguageModelDataPart`、跨 realm 的 `Uint8Array`、JSON 往返后的 `{"0":137,...}`、以及被宿主塞进文本里的 `{"$mid":24,"mimeType":...,"data":...}`（键前带序列化标记）、`{"mimeType":...,"size":...,"data":...}`、`{"name":...,"response":{"images":[...]}}` 和 `data:image/...;base64,...`
- 修复：base64 图片如果以**普通消息文本**到达（而不是工具结果），之前完全不会被识别；现在所有消息文本都会扫描并还原成 `image_url`
- 修复：宿主有时把 base64 **文本**装进字节数组（二次编码），原样转发会让平台报 `400 Failed to load image: cannot identify image file`；现在按文件头识别真实格式，必要时解开一层嵌套编码
- 修复：截断的图片会让平台报 `400 image file is truncated`，而一张坏图会让**整个请求**失败（历史消息里的坏图会持续毒化对话）。现在校验图片完整性（PNG 的 IEND、JPEG 的 FFD9、GIF 的 0x3B、BMP/WEBP 的长度字段），不完整或无法解码的图片一律不发送，改为文本占位说明
- 图片 mime 以实际字节为准，不再信任声明的 `mimeType`
- 非图片的二进制工具结果改为摘要占位（`[binary ... omitted]`），不再把原始字节塞进上下文
- 当前模型不支持图像输入时，图片替换为 `[image omitted ...]` 说明文本
- token 估算不再把 base64 长度算进去，改为按图片数量估算（每张 800），避免大图导致上下文被误判超限
- 输出面板新增诊断：`incoming (N): user[LanguageModelTextPart] ...` 列出每条消息的内容类型，`image sources: ...` 说明图片从哪识别出来，另有 `unrecognised base64 blob (N chars, starts "…")` 提示未覆盖的载荷形态
- 新增 `npm test`：21 个用例覆盖上述全部载荷形态（通过 `vm` 桩掉 `vscode` 模块，无需启动 VS Code）

## 0.1.0

- 首个版本：把同济大学人工智能服务平台的模型接入 Copilot Chat 的 `Tongji` 模型组
- 自动发现套餐内可用模型，支持流式输出、深度思考内容、工具调用、图像输入与用量上报
- 每个模型独立的思考深度选择器（映射平台 `reasoning_effort`）
- 内网地址优先、系统 DNS 回退，规避公网入口 `403 当前网络环境不支持`
