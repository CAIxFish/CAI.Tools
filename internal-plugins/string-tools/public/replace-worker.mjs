import { extractMatches, replaceText } from './transforms.mjs'

/**
 * 在可终止的线程执行正则操作，将完整结果或错误发回插件界面。
 * @param {MessageEvent<{tool: string, text: string, options: object}>} event 当前正则任务。
 * @returns {void} 无返回值。
 */
self.onmessage = (event) => {
  // 仅发布完整转换结果，错误不携带输入正文。
  try {
    const { tool, text, options } = event.data
    const result =
      tool === 'extract' ? extractMatches(text, options) : { output: replaceText(text, options) }
    self.postMessage({ result })
  } catch (error) {
    self.postMessage({ error: error.message })
  }
}
