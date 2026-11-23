# CAI.Tools 统一语音架构设计（TTS + STT）

> 版本：M1–M3 全量落地版  
> 合规基线：主仓零 GPL/AGPL 依赖、零安装包体积膨胀、凭据留在主进程设备库

## 1. 背景与目标

移除 `@andresaya/edge-tts`（GPL-3.0-only）后，CAI.Tools 建立一套统一归口到 **CAI Provider 体系** 的语音能力（`tts` 语音合成与 `stt` 语音识别），同时满足：

1. **开箱即用**：免 API Key、免下载、纯离线即可由操作系统原生引擎朗读；
2. **免费离线高音质**：支持按需下载开源神经语音模型（Kokoro-82M v1.1-zh / SenseVoice-Small，Apache-2.0），以独立外部进程运行，既不膨胀安装包，也不与主进程产生 GPL 或 Electron ABI 耦合；
3. **云端与自建网关互通**：复用 CAI 统一 `aiProviderService` 凭据，直接支持 OpenAI 兼容 `/audio/speech` 与 `/audio/transcriptions`；
4. **插件生态开放**：任何插件均可通过 `plugin.json` 声明 `tts` / `stt` provider，或通过 `ztools.tts` / `ztools.stt` / `ztools.providers` 消费默认语音能力。

## 2. 通道矩阵

| 类型        | Provider ID           | 实现方式                                                                                                                     | 离线          | 许可证与包体积                   |
| ----------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------- | -------------------------------- |
| `tts`       | `builtin-system-tts`  | Windows WinRT OneCore（回退 SAPI5，stdin 传正文防注入）/ macOS `say` + `afconvert` / Linux 外部 `espeak-ng`                  | ✅            | OS 原生，0 依赖，0 包体增量      |
| `tts`       | `builtin-local-tts`   | `LocalNeuralVoiceManager` 按需下载至 `~/.cai-tools/voice-engine`，独立外部进程调用 `sherpa-onnx` + Kokoro-82M v1.1-zh (INT8) | ✅            | Apache-2.0，按需下载，0 包体增量 |
| `tts`       | `builtin-openai-tts`  | 复用 `aiProviderService`，请求 `POST ${apiUrl}/audio/speech`                                                                 | 云端/本地网关 | 纯自研 `fetch`，MIT              |
| `stt`       | `builtin-openai-stt`  | 复用 `DshPetSpeechService` 安全边界，请求 `POST ${apiUrl}/audio/transcriptions`                                              | 云端/本地网关 | 纯自研 `fetch`，MIT              |
| `stt`       | `builtin-local-stt`   | `LocalNeuralVoiceManager` 按需下载 SenseVoice-Small (INT8)，独立外部进程离线转写                                             | ✅            | Apache-2.0，按需下载，0 包体增量 |
| `tts`/`stt` | `plugin:<name>:<key>` | 第三方插件通过 `registerProvider` 接入                                                                                       | 视插件而定    | 插件独立分发                     |

## 3. 核心模块落点

- **共享契约**：`src/shared/providerShared.ts`（扩展 `ProviderType`、`TtsInput`/`TtsOutput`、`SttInput`/`SttOutput`、`TtsVoiceInfo`、`ProviderRuntimeStatus`）
- **音频安全与校验**：`src/main/core/voice/audioUtils.ts`（文本上限 500 字、TTS 音频 ≤ 5 MiB、STT WAV ≤ 768 KiB、WAV/MP3/OGG/WebM 魔数校验）
- **内置语音通道**：
  - `src/main/core/voice/systemTtsProvider.ts`
  - `src/main/core/voice/openaiTtsProvider.ts`
  - `src/main/core/voice/openaiSttProvider.ts`
  - `src/main/core/voice/localNeuralVoiceManager.ts`
  - `src/main/core/voice/voiceProviderRegistry.ts`
- **桌面伙伴桥接与补丁**：
  - `patches/dsh-pet/0016-voice-provider-voices-and-mime.patch`（透传音色、动态 `/voice/voices`、`cacheScope`、多 MIME 缓存与响应）
  - `src/main/core/desktopPet/dshPetVoiceBridge.ts`
  - `src/main/core/desktopPet/dshPetRuntime.ts` 与 `resources/dsh-pet-cai.cjs`
- **插件消费与设置界面**：
  - `src/main/api/plugin/providers.ts`、`src/main/api/plugin/internal.ts`、`resources/preload.js`
  - `internal-plugins/setting/src/views/ProvidersSetting/components/VoiceProviders.vue`
  - `internal-plugins/setting/src/views/DesktopCompanionSetting/DesktopCompanionSetting.vue`

## 4. 安全与隔离约束

1. **凭据隔离**：OpenAI TTS/STT 的 API Key 只留在主进程，禁止重定向（`redirect: 'error'`），所有网络/HTTP 错误正文脱敏后返回。
2. **防命令注入**：Windows 系统 TTS 只通过子进程 `stdin` 传递 UTF-8 待朗读正文，关闭 Shell 解析（`shell: false`）。
3. **下载与解压安全**：本地神经语音支持 SHA-256 强制校验，解压前逐条校验相对路径防路径穿越与符号链接，使用暂存目录原子发布；闲置 5 分钟自动清理推理定时器，支持一键卸载清理。
4. **缓存隔离**：桌宠语音缓存键包含 `providerId + paramsHash + voice + rate + text`，切换通道或模型后不串音。
