import './style.css'
import type {
  DesktopPetBridge,
  PetAction,
  PetManifest,
  PetIdleState,
  PetNaturalEvent,
  PetSnapshot
} from '../../../shared/desktopPetTypes'
import { validatePetManifest, PET_ACTIONS } from '../../../shared/desktopPetManifest'
import { getPetFrame } from './player'
import { drawPetRig } from './rig'
import { isRunning, MOTION_DURATION, nextActionElapsed, runningRate } from './motion'
import { PetClickArbiter } from './interaction'
import { drawNaturalFeedback, getNaturalFeedbackFrame } from './naturalFeedback'
import manifestData from './assets/manifest.json'
import atlasUrl from './assets/atlas.png?url'
import partsUrl from './assets/parts.png?url'

declare global {
  interface Window {
    desktopPet: DesktopPetBridge
  }
}

const bridge = window.desktopPet
const canvas = document.querySelector<HTMLCanvasElement>('#pet')!
const ball = document.querySelector<HTMLDivElement>('#ball')!
const letter = document.querySelector<HTMLSpanElement>('#letter')!
const surface = document.querySelector<HTMLDivElement>('#surface')!
const ctx = canvas.getContext('2d')!
const clicks = new PetClickArbiter()
let snapshot: PetSnapshot
let manifest: PetManifest
let atlas: ImageBitmap | null = null
let parts: ImageBitmap | null = null
let loading: Promise<void> | null = null
let revision = 0
let gaze = { x: 0, y: 0 }
let gazeDirty = true
let action: PetAction = 'idle'
let idleState: PetIdleState = { action: 'idle', drink: 0, cycle: 0 }
let playingCoffee: PetIdleState | null = null
let reacting = false
let naturalFeedback: { kind: PetNaturalEvent; elapsed: number } | null = null
let resetActionOnResume = false
let elapsed = 0
let lastTime = performance.now()
let lastFrame = -1
let sleepMix = 0
let runRate = 1
let lastDragTime = 0
let timer: ReturnType<typeof setTimeout> | undefined
let gesture: { pointer: number; x: number; y: number; lastX: number; dragging: boolean } | null =
  null

/**
 * 判断当前快照是否能够显示宠物。
 * @returns 是否为有效宠物模式。
 */
function isPetMode(): boolean {
  return snapshot?.config.mode === 'pet' && !snapshot.error
}

/**
 * 加载固定内置素材并生成低分辨率alpha掩码。
 * @returns 加载完成的 Promise。
 * @throws 图片或帧数据不合法时抛错。
 */
async function loadAtlas(): Promise<void> {
  if (atlas && parts) return
  const response = await fetch(atlasUrl)
  if (!response.ok) throw new Error('宠物图片读取失败')
  const blob = await response.blob()
  if (blob.size > 20 * 1024 * 1024) throw new Error('宠物图片超过大小限制')
  const image = await createImageBitmap(blob)
  let partImage: ImageBitmap | null = null
  try {
    // 图集负责命中掩码，分层原画负责连续呈现；二者必须同时加载成功。
    const partResponse = await fetch(partsUrl)
    if (!partResponse.ok) throw new Error('宠物分层图片读取失败')
    partImage = await createImageBitmap(await partResponse.blob())
    if (partImage.width !== 1254 || partImage.height !== 1254)
      throw new Error('宠物分层图片尺寸不匹配')
    manifest = validatePetManifest(manifestData, image.width, image.height)
    const maskCanvas = document.createElement('canvas')
    maskCanvas.width = 48
    maskCanvas.height = 64
    const maskContext = maskCanvas.getContext('2d', { willReadFrequently: true })!
    const masks: Uint8Array[] = []
    for (let row = 0; row < manifest.rows; row++) {
      for (let col = 0; col < manifest.columns; col++) {
        maskContext.clearRect(0, 0, 48, 64)
        maskContext.drawImage(
          image,
          col * manifest.cell.width,
          row * manifest.cell.height,
          manifest.cell.width,
          manifest.cell.height,
          0,
          0,
          48,
          64
        )
        // 连续关节动作会经过两个采样帧之间的位置，命中区域合并相邻姿势以免手脚闪穿。
        const clip = Object.values(manifest.clips).find(
          /**
           * 根据素材行查找所属动作。
           * @param candidate 动作清单项。
           * @returns 是否属于当前行。
           */
          (candidate) => candidate.row === row
        )
        if (clip && col < clip.frames) {
          for (const offset of [-1, 1]) {
            const adjacent = clip.loop
              ? (col + offset + clip.frames) % clip.frames
              : Math.max(0, Math.min(clip.frames - 1, col + offset))
            maskContext.drawImage(image, adjacent * 192, row * 256, 192, 256, 0, 0, 48, 64)
          }
        }
        const pixels = maskContext.getImageData(0, 0, 48, 64).data
        const mask = new Uint8Array(48 * 64)
        for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4 + 3] > 16 ? 1 : 0
        const required = PET_ACTIONS.some(
          /**
           * 判断当前元素是否触及输入校验边界。
           * @param name 当前回调输入。
           * @returns 是否满足检查条件。
           */
          (name) => manifest.clips[name].row === row && col < manifest.clips[name].frames
        )
        const occupied = mask.reduce(
          /**
           * 累计帧时间或掩码占用量。
           * @param sum 当前回调输入。
           * @param alpha 当前回调输入。
           * @returns 更新后的累计值。
           */
          (sum, alpha) => sum + alpha,
          0
        )
        if (
          (required && occupied === 0) ||
          (!required && occupied > 0) ||
          occupied > mask.length * 0.9
        ) {
          throw new Error('宠物图片存在缺帧或不透明背景')
        }
        masks.push(mask)
      }
    }
    bridge.masks(masks, 48, 64)
    atlas = image
    parts = partImage
  } catch (error) {
    image.close()
    partImage?.close()
    throw error
  }
}

/**
 * 按时钟绘制动作和自然反馈，暂停冻结两种时钟，结束后擦除装饰并释放优先权。
 * @returns 无返回值。
 */
function render(): void {
  clearTimeout(timer)
  if (!atlas || !parts || !isPetMode() || document.hidden) return
  const now = performance.now()
  const delta = Math.max(0, now - lastTime)
  if (!snapshot.config.paused) {
    elapsed += delta * (isRunning(action) ? runRate : 1)
    if (naturalFeedback) naturalFeedback.elapsed += delta
    // 同一圆壳内完成睡眠换装；暂停冻结进度，打断时从当前位置反向恢复。
    const target = action === 'sleeping' ? 1 : 0
    const change = delta / MOTION_DURATION.transition
    sleepMix =
      target > sleepMix ? Math.min(target, sleepMix + change) : Math.max(target, sleepMix - change)
  }
  lastTime = now
  const feedbackFrame = naturalFeedback
    ? getNaturalFeedbackFrame(naturalFeedback.kind, naturalFeedback.elapsed)
    : null
  const feedbackEnded = !!naturalFeedback && !feedbackFrame
  if (feedbackEnded) {
    naturalFeedback = null
    canvas.dataset.natural = ''
    reacting = false
    if (!gesture) applyIdleState(idleState)
  }
  let selected = getPetFrame(manifest.clips[action], action === 'idle' ? 0 : elapsed)
  if (selected.done) {
    reacting = false
    // 确认使用实际播放的代号；输入唤醒后的旧确认不能触发睡眠。
    if (action === 'coffee' && playingCoffee) {
      bridge.send({
        type: 'coffeeFinished',
        cycle: playingCoffee.cycle,
        drink: playingCoffee.drink
      })
      playingCoffee = null
      action = 'idle'
    } else {
      action = gesture ? 'idle' : idleState.action
      if (action === 'coffee') playingCoffee = { ...idleState }
    }
    elapsed = 0
    selected = getPetFrame(manifest.clips[action], 0)
  }
  const index = manifest.clips[action].row * manifest.columns + selected.frame
  // 连续绘制复用同一圆壳与关节，不再在独立原画帧间切换造型。
  if (index !== lastFrame || gazeDirty || !snapshot.config.paused || feedbackEnded) {
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    ctx.scale(canvas.width / 192, canvas.height / 256)
    drawPetRig(ctx, parts, {
      action,
      elapsed,
      gaze,
      sleepMix,
      natural: naturalFeedback?.kind,
      naturalElapsed: naturalFeedback?.elapsed
    })
    ctx.restore()
    canvas.dataset.gazeX = String(gaze.x)
    canvas.dataset.gazeY = String(gaze.y)
    canvas.dataset.sleepMix = String(sleepMix)
    canvas.dataset.phase = String(elapsed)
    if (action === 'sleeping') drawSleepZzz()
    else canvas.dataset.zzz = 'false'
    if (naturalFeedback && feedbackFrame)
      drawNaturalFeedback(ctx, canvas.width, canvas.height, naturalFeedback.kind, feedbackFrame)
    gazeDirty = false
    lastFrame = index
    canvas.dataset.frame = String(index)
    canvas.dataset.action = action
    canvas.dataset.ready = 'true'
    if (index !== Number(canvas.dataset.sentFrame)) {
      bridge.send({ type: 'frame', index })
      canvas.dataset.sentFrame = String(index)
    }
  }
  if (!snapshot.config.paused)
    timer = setTimeout(render, action === 'idle' && !naturalFeedback && sleepMix === 0 ? 50 : 16)
}

/**
 * 在睡眠头部上方绘制三个错相漂浮的 z 字母，暂停时冻结透明度和位置。
 * @returns 无返回值。
 */
function drawSleepZzz(): void {
  ctx.save()
  ctx.scale(canvas.width / 192, canvas.height / 256)
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = '#8db5ef'
  ctx.strokeStyle = '#164f43'
  ctx.lineWidth = 1.5
  // 三个普通字母从天线左侧依次浮起，大小随高度增加。
  for (let i = 0; i < 3; i++) {
    const phase = (elapsed / 2400 + i / 3) % 1
    ctx.globalAlpha = Math.sin(Math.PI * phase)
    ctx.font = `bold ${12 + phase * 8}px sans-serif`
    const x = 44 + phase * 14
    const y = 110 - phase * 48
    ctx.strokeText('z', x, y)
    ctx.fillText('z', x, y)
  }
  ctx.restore()
  canvas.dataset.zzz = 'true'
}

/**
 * 接收系统空闲动作，手势、挥手与轻互动优先；后台循环不截断前台互动。
 * @param state 主进程的空闲循环状态。
 * @returns 无返回值。
 */
function applyIdleState(state: PetIdleState): void {
  const changedCoffee = state.cycle !== idleState.cycle || state.drink !== idleState.drink
  idleState = state
  canvas.dataset.drink = String(state.drink)
  if (snapshot?.config.paused || gesture || action === 'waving' || reacting) return
  // 动作只在收到新的饮用请求时重启，配置快照不能重复播放同一杯。
  if (state.action === 'coffee' && (action !== 'coffee' || changedCoffee)) {
    playingCoffee = { ...state }
    if (action === 'coffee') action = 'idle'
  } else if (state.action !== 'coffee') playingCoffee = null
  setAction(state.action)
}

/**
 * 切换动作；双向跑动保留步态，其他动作从准备姿态开始。
 * @param next 下一动作。
 * @returns 无返回值。
 */
function setAction(next: PetAction): void {
  if (action === next) return
  elapsed = nextActionElapsed(action, next, elapsed)
  action = next
  lastTime = performance.now()
  render()
}

/**
 * 仅在像素尺寸变化时重建等比例画布，保留正在播放的动作时钟。
 * @returns 无返回值。
 */
function resize(): void {
  if (!manifest) return
  // 按素材比例生成缓冲区；窗口临时改变比例时由 object-fit 等比例容纳。
  const scale = Math.min(innerWidth / manifest.cell.width, innerHeight / manifest.cell.height)
  const width = Math.max(1, Math.round(manifest.cell.width * scale * devicePixelRatio))
  const height = Math.max(1, Math.round(manifest.cell.height * scale * devicePixelRatio))
  if (canvas.width === width && canvas.height === height) {
    render()
    return
  }
  canvas.width = width
  canvas.height = height
  lastFrame = -1
  // render 自行累计经过的时间；移窗产生的 resize 不得吞掉帧间时间。
  render()
}

/**
 * 取消手势、轻互动和延迟点击，释放原生拖动锁与动作优先权。
 * @returns 无返回值。
 */
function cancelGesture(): void {
  cancelNaturalFeedback()
  reacting = false
  resetActionOnResume = false
  cancelPendingInput()
  setAction('idle')
  render()
}

/**
 * 释放输入和原生捕获但不改变当前动画或反馈时钟，供暂停冻结使用。
 * @returns 无返回值。
 */
function cancelPendingInput(): void {
  clicks.cancel()
  bridge.send({ type: 'press', active: false })
  bridge.send({ type: 'fileHover', active: false })
  if (gesture?.dragging) bridge.send({ type: 'dragEnd', cancelled: true })
  const pointer = gesture?.pointer
  gesture = null
  if (pointer !== undefined && surface.hasPointerCapture(pointer))
    surface.releasePointerCapture(pointer)
  surface.classList.remove('file-hover')
}

/**
 * 清除短暂装饰并强制下一帧恢复原图，防止打断后残留心形或光圈。
 * @returns 无返回值。
 */
function cancelNaturalFeedback(): void {
  naturalFeedback = null
  canvas.dataset.natural = ''
  lastFrame = -1
}

/**
 * 为宿主确认的自然动作给出反馈，保持用户手势优先且不改变窗口位置。
 * @param kind 已经过 preload 白名单校验的事件。
 * @returns 无返回值。
 */
function applyNaturalFeedback(kind: PetNaturalEvent): void {
  if (
    !isPetMode() ||
    snapshot.config.paused ||
    document.hidden ||
    (gesture && (kind !== 'wake' || gesture.dragging))
  )
    return
  playingCoffee = null
  naturalFeedback = { kind, elapsed: 0 }
  canvas.dataset.natural = kind
  canvas.dataset.naturalCount = String(Number(canvas.dataset.naturalCount || 0) + 1)
  reacting = kind !== 'settle'
  // 轻抚与唤醒用各自的眼睑/姿态反馈，不再一律挥手；圆壳始终不拉伸。
  action = 'idle'
  elapsed = 0
  lastTime = performance.now()
  lastFrame = -1
  render()
}

/**
 * 应用最新快照，丢弃异步加载期间过期的设置。
 * @param next 主进程快照。
 * @returns 更新完成的 Promise。
 */
async function applySnapshot(next: PetSnapshot): Promise<void> {
  const current = ++revision
  // 进入暂停时释放未交付输入，但保留当前画面；已取消拖动在恢复后回到空闲动作。
  if (
    !snapshot ||
    snapshot.config.mode !== next.config.mode ||
    snapshot.config.size !== next.config.size ||
    next.error
  ) {
    cancelGesture()
  } else {
    if (!snapshot.config.paused && next.config.paused) {
      resetActionOnResume = gesture?.dragging === true
      cancelPendingInput()
    }
    if (!snapshot.config.paused) {
      const delta = Math.max(0, performance.now() - lastTime)
      elapsed += delta
      if (naturalFeedback) naturalFeedback.elapsed += delta
    } else if (!next.config.paused && resetActionOnResume) {
      resetActionOnResume = false
      action = 'idle'
      elapsed = 0
      lastFrame = -1
    }
  }
  snapshot = next
  canvas.dataset.paused = String(next.config.paused)
  // 初始快照覆盖订阅前丢失的空闲消息；暂停只保存状态，不切换当前画面。
  applyIdleState(next.idle)
  lastTime = performance.now()
  clearTimeout(timer)
  letter.textContent = next.letter || 'Z'
  ball.hidden = isPetMode()
  canvas.hidden = !isPetMode()
  if (!isPetMode()) return
  try {
    loading ??= loadAtlas().finally(
      /**
       * 释放加载中的标记，允许后续请求重试。
       * @returns 无返回值。
       */
      () => {
        loading = null
      }
    )
    await loading
    if (current !== revision) return
    resize()
  } catch (error) {
    if (current === revision)
      bridge.send({
        type: 'failure',
        message: error instanceof Error ? error.message : '宠物加载失败'
      })
  }
}

surface.addEventListener(
  'pointerdown',
  /**
   * 处理 pointerdown 事件，维护对应的窗口或页面状态。
   * @param event 当前事件及其调用上下文。
   * @returns 无返回值。
   */
  (event) => {
    if (event.button !== 0) return
    cancelNaturalFeedback()
    // 指针接管轻互动后必须释放优先权，后续空闲循环才能恢复。
    if (reacting) {
      reacting = false
      playingCoffee = null
      setAction('idle')
    }
    // 按压即时唤醒，不等待下一次系统采样；拖动/挥手继续拥有动作优先级。
    if (!snapshot?.config.paused && (action === 'coffee' || action === 'sleeping')) {
      playingCoffee = null
      setAction('idle')
    }
    bridge.send({ type: 'press', active: true })
    gesture = {
      pointer: event.pointerId,
      x: event.screenX,
      y: event.screenY,
      lastX: event.screenX,
      dragging: false
    }
    surface.setPointerCapture(event.pointerId)
    render()
  }
)
surface.addEventListener(
  'pointermove',
  /**
   * 达到拖动阈值后立即播放跑步，水平位移决定朝向。
   * @param event 当前事件及其调用上下文。
   * @returns 无返回值。
   */
  (event) => {
    if (!gesture) return
    if (!gesture.dragging && Math.hypot(event.screenX - gesture.x, event.screenY - gesture.y) > 5) {
      cancelNaturalFeedback()
      reacting = false
      gesture.dragging = true
      clicks.cancel()
      bridge.send({ type: 'dragStart', x: gesture.x, y: gesture.y })
      // 纯垂直拖动也进入跑步，避免必须先横向移动才能播放动画。
      setAction(event.screenX < gesture.x ? 'running-left' : 'running-right')
      lastDragTime = performance.now()
    }
    if (gesture.dragging && Math.abs(event.screenX - gesture.lastX) > 2) {
      const now = performance.now()
      runRate = runningRate(event.screenX - gesture.lastX, now - lastDragTime)
      lastDragTime = now
      setAction(event.screenX > gesture.lastX ? 'running-right' : 'running-left')
      gesture.lastX = event.screenX
    }
  }
)
surface.addEventListener(
  'pointerup',
  /**
   * 处理 pointerup 事件，维护对应的窗口或页面状态。
   * @param event 当前事件及其调用上下文。
   * @returns 无返回值。
   */
  (event) => {
    if (!gesture || gesture.pointer !== event.pointerId) return
    const dragged = gesture.dragging
    bridge.send({ type: 'press', active: false })
    gesture = null
    if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId)
    if (dragged) {
      bridge.send({ type: 'dragEnd' })
      setAction('idle')
    } else
      clicks.click(
        /**
         * 处理当前回调并同步桌面入口状态。
         * @returns 当前表达式的计算结果。
         */
        () => {
          setAction('waving')
          bridge.send({ type: 'click' })
        },
        /**
         * 处理当前回调并同步桌面入口状态。
         * @returns 当前表达式的计算结果。
         */
        () => bridge.send({ type: 'doubleClick' })
      )
  }
)
surface.addEventListener('pointercancel', cancelGesture)
surface.addEventListener(
  'lostpointercapture',
  /**
   * 处理 lostpointercapture 事件，维护对应的窗口或页面状态。
   * @returns 无返回值。
   */
  () => {
    if (gesture) cancelGesture()
  }
)
surface.addEventListener(
  'contextmenu',
  /**
   * 处理 contextmenu 事件，维护对应的窗口或页面状态。
   * @param event 当前事件及其调用上下文。
   * @returns 无返回值。
   */
  (event) => {
    event.preventDefault()
    cancelGesture()
    bridge.send({ type: 'contextMenu' })
  }
)
surface.addEventListener(
  'dragover',
  /**
   * 处理 dragover 事件，维护对应的窗口或页面状态。
   * @param event 当前事件及其调用上下文。
   * @returns 无返回值。
   */
  (event) => {
    event.preventDefault()
    // 文件拖入优先于装饰和未完成点击，避免投递文件时出现轻抚反馈。
    cancelGesture()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    bridge.send({ type: 'fileHover', active: true })
    surface.classList.add('file-hover')
  }
)
surface.addEventListener(
  'dragleave',
  /**
   * 处理 dragleave 事件，维护对应的窗口或页面状态。
   * @returns 当前表达式的计算结果。
   */
  () => {
    surface.classList.remove('file-hover')
    bridge.send({ type: 'fileHover', active: false })
  }
)
surface.addEventListener(
  'drop',
  /**
   * 处理 drop 事件，维护对应的窗口或页面状态。
   * @param event 当前事件及其调用上下文。
   * @returns 无返回值。
   */
  (event) => {
    event.preventDefault()
    cancelGesture()
    if (event.dataTransfer) bridge.drop(Array.from(event.dataTransfer.files))
  }
)
window.addEventListener(
  'blur',
  /**
   * 失焦仅取消未结束的按压或拖动，保留点击切换主窗口后的挥手。
   * @returns 无返回值。
   */
  () => {
    // 单击交付前已释放手势；主窗口获得焦点不应中断已开始的动画。
    if (gesture) cancelGesture()
  }
)
window.addEventListener('resize', resize)
document.addEventListener(
  'visibilitychange',
  /**
   * 处理 visibilitychange 事件，维护对应的窗口或页面状态。
   * @returns 无返回值。
   */
  () => {
    clearTimeout(timer)
    lastTime = performance.now()
    if (document.hidden) cancelGesture()
    else render()
  }
)
const unsubscribe = bridge.onSnapshot(
  /**
   * 处理当前回调并同步桌面入口状态。
   * @param value 当前回调输入。
   * @returns 无返回值。
   */
  (value) => {
    void applySnapshot(value)
  }
)
const unsubscribeIdle = bridge.onIdle(applyIdleState)
const unsubscribeNatural = bridge.onNatural(applyNaturalFeedback)
const unsubscribeInputReset = bridge.onInputReset(cancelGesture)
const unsubscribeReaction = bridge.onReaction(
  /**
   * 播放本地互动动作；不把主动喂食计入系统空闲咖啡循环。
   * @param line 宿主生成的互动台词。
   * @returns 无返回值。
   */
  (line) => {
    if (!isPetMode() || snapshot.config.paused || gesture) return
    if (line.action !== 'waving' && line.action !== 'coffee') return
    playingCoffee = null
    reacting = true
    canvas.dataset.reaction = line.emotion
    action = 'idle'
    setAction(line.action)
  }
)
const unsubscribeGaze = bridge.onGaze(
  /**
   * 接收系统光标方向，待机按需重绘，暂停时保持当前眼睛位置。
   * @param point 归一化方向。
   * @returns 无返回值。
   */
  (point) => {
    if (!Number.isFinite(point.x) || !Number.isFinite(point.y) || snapshot?.config.paused) return
    const next = { x: Math.max(-1, Math.min(1, point.x)), y: Math.max(-1, Math.min(1, point.y)) }
    if (next.x === gaze.x && next.y === gaze.y) return
    gaze = next
    gazeDirty = true
    if (action === 'idle') render()
  }
)
window.addEventListener(
  'beforeunload',
  /**
   * 处理 beforeunload 事件，维护对应的窗口或页面状态。
   * @returns 无返回值。
   */
  () => {
    cancelGesture()
    clearTimeout(timer)
    unsubscribe()
    unsubscribeIdle()
    unsubscribeReaction()
    unsubscribeNatural()
    unsubscribeInputReset()
    unsubscribeGaze()
    atlas?.close()
    parts?.close()
  }
)
void bridge.ready().then(applySnapshot)
