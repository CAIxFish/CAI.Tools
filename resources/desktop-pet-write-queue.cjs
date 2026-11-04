'use strict'

/**
 * 创建实例私有的串行队列，失败不污染后续操作。
 * @returns {object} run 和等待已提交操作的 idle 入口。
 */
function createWriteQueue() {
  let tail = Promise.resolve()
  /**
   * 收敛内部尾部，不改变调用者持有的结果 Promise。
   * @returns {void} 无返回值。
   */
  function settled() {}
  /**
   * 按提交顺序执行操作，并保留各自结果或拒绝。
   * @param {Function} operation 同步或异步操作。
   * @returns {Promise<unknown>} 当前操作的结果。
   */
  function run(operation) {
    /**
     * 不向当前操作透传前一次结果。
     * @returns {unknown} 当前操作结果。
     * @throws 同步失败由返回 Promise 保留原错误。
     */
    function execute() {
      return operation()
    }
    const result = tail.then(execute)
    tail = result.then(settled, settled)
    return result
  }
  /**
   * 等待调用前已提交的操作，不等待后来提交的操作。
   * @returns {Promise<void>} 当前尾部结束的 Promise。
   */
  function idle() {
    return tail
  }
  return { run, idle }
}
module.exports = { createWriteQueue }
