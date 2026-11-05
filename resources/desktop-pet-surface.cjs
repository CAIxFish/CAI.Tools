'use strict'

const endpoints = new Set([
  '/config',
  '/config/meta',
  '/pet-display',
  '/pet-config',
  '/todos',
  '/state',
  '/models',
  '/work-status',
  '/focus-session',
  '/sleep',
  '/wake',
  '/chat',
  '/chat/memory',
  '/anim',
  '/position',
  '/throw',
  '/pose',
  '/pose/report',
  '/lock',
  '/lock/release',
  '/whisper',
  '/broadcast',
  '/bubble/clear',
  '/menu/item',
  '/menu/events',
  '/menu/click',
  '/voice/voices',
  '/voice/speak',
  '/voice/hear',
  '/balance',
  '/reload'
])

/**
 * 校验宿主可访问的相对端点，避免将私有凭据发往外部或歧义路径。
 * @param {string} path 相对宠物路由的路径与可选查询串。
 * @returns {string} 保持原样的已校验路径。
 * @throws 路径越界、未知或携带凭据参数时抛错。
 */
function validateRequestPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || /[\\#\s]/.test(path))
    throw new Error('Invalid desktop pet request path')
  const [pathname, ...query] = path.split('?')
  if (
    pathname.includes('%') ||
    pathname.includes('..') ||
    pathname.includes('//') ||
    (!endpoints.has(pathname) && !/^\/todos\/[a-zA-Z0-9_-]+$/.test(pathname))
  )
    throw new Error('Unknown desktop pet endpoint')
  for (const key of new URLSearchParams(query.join('?')).keys())
    if (/token/i.test(key)) throw new Error('Desktop pet credentials are private')
  return path
}

/**
 * 以同一最新意图控制所有透明窗口及其随窗资源。
 * @param {object} options 窗口装配和清理回调。
 * @param {Function} options.create 同步创建当前配置需要的显示端。
 * @param {Function} options.destroy 同步释放显示端与其计时器。
 * @param {boolean} [options.initialVisible] 初始显示偏好。
 * @returns {object} 最新显示门控、重建与关闭入口。
 */
function createSurfaceController({ create, destroy, initialVisible = true }) {
  let visible = !!initialVisible
  let suppressed = false
  let stopped = false
  let active = false

  /**
   * 为主动和迟到的显示回调提供统一门控。
   * @returns {boolean} 是否允许显示。
   */
  function canShow() {
    return visible && !suppressed && !stopped
  }

  /**
   * 同步资源与最新门控，创建失败清理部分资源后允许重试。
   * @param {boolean} [rebuild] 是否丢弃旧显示端并按新配置重建。
   * @returns {void} 无返回值。
   * @throws 创建或释放显示端失败时抛错。
   */
  function reconcile(rebuild = false) {
    if (active && (rebuild || !canShow())) {
      active = false
      destroy()
    }
    if (!active && canShow()) {
      active = true
      try {
        create()
      } catch (error) {
        active = false
        destroy()
        throw error
      }
    }
  }

  return {
    canShow,
    /**
     * 检查显示资源是否已成功创建且当前仍允许显示。
     * @returns {boolean} 显示资源已激活时为 true。
     */
    isActive: () => active && canShow(),
    /**
     * 保存显示偏好并协调现有窗口。
     * @param {boolean} value 是否显示。
     * @returns {void} 无返回值。
     */
    setVisible(value) {
      visible = !!value
      reconcile()
    },
    /**
     * 抑制期间不保留透明窗口，恢复时读取最新显示偏好。
     * @param {boolean} value 是否受系统抑制。
     * @returns {void} 无返回值。
     */
    setSuppressed(value) {
      suppressed = !!value
      reconcile()
    },
    /**
     * 重新读取配置，但隐藏或抑制时不创建窗口。
     * @returns {void} 无返回值。
     */
    rebuild() {
      reconcile(true)
    },
    /**
     * 撤销本控制器的全部显示能力。
     * @returns {void} 无返回值。
     */
    shutdown() {
      stopped = true
      reconcile()
    }
  }
}

module.exports = { createSurfaceController, validateRequestPath }
