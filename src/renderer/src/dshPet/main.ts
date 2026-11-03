import './style.css'
import type {
  DesktopPetBridge,
  PetIdleState,
  PetNaturalEvent,
  PetSnapshot
} from '../../../shared/desktopPetTypes'
import type { PetUtterance } from '../../../shared/desktopPetCompanionTypes'
import { DSH_PET_BUBBLE_SPACE } from '../../../shared/desktopPetLayout'
import { PetClickArbiter } from '../desktopPet/interaction'
import { DshPetPlayer, type DshAction } from './player'
import idle from './assets/idle.webm?url'
import dragging from './assets/dragging.webm?url'
import walking from './assets/walking.webm?url'
import thinking from './assets/thinking.webm?url'
import working from './assets/working.webm?url'
import result from './assets/result.webm?url'
import waiting from './assets/waiting.webm?url'
import success from './assets/success.webm?url'
import error from './assets/error.webm?url'
import sleeping from './assets/sleeping.webm?url'
import waving from './assets/waving.webm?url'

declare global {
  interface Window {
    desktopPet: DesktopPetBridge
  }
}

const bridge = window.desktopPet
const canvas = document.querySelector<HTMLCanvasElement>('#pet')!
const surface = document.querySelector<HTMLDivElement>('#surface')!
const ball = document.querySelector<HTMLDivElement>('#ball')!
const letter = document.querySelector<HTMLSpanElement>('#letter')!
const bubble = document.querySelector<HTMLDivElement>('#bubble')!
// 与宿主窗口使用同一留白尺寸，文字区不能挤压或覆盖原始宠物画幅。
surface.style.setProperty('--pet-bubble-space', `${DSH_PET_BUBBLE_SPACE}px`)
const context = canvas.getContext('2d')!
const maskCanvas = document.createElement('canvas')
maskCanvas.width = 48
maskCanvas.height = 64
const maskContext = maskCanvas.getContext('2d', { willReadFrequently: true })!
const clicks = new PetClickArbiter()
const lifetime = new AbortController()
let snapshot: PetSnapshot | undefined
let idleState: PetIdleState = { action: 'idle', cycle: 0, drink: 0 }
let coffee: PetIdleState | null = null
let completedCoffee = ''
let shortFeedback = false
let resetOnResume = false
let disposed = false
let snapshotRevision = 0
let raf = 0
let lastMask = -Infinity
let bubbleTimer: ReturnType<typeof setTimeout> | undefined
let feedbackTimer: ReturnType<typeof setTimeout> | undefined
let gesture: { pointer: number; x: number; y: number; dragging: boolean } | null = null
const player = new DshPetPlayer(
  [document.createElement('video'), document.createElement('video')],
  { idle, dragging, walking, thinking, working, result, waiting, success, error, sleeping, waving },
  { changed: mediaChanged, ended: mediaEnded, failure: fail }
)

/**
 * 将受控媒体故障传给宿主降级，并留下测试可观察信息。
 * @param message 有界故障描述。
 * @returns 无返回值。
 */
function fail(message: string): void {
  if (disposed) return
  canvas.dataset.error = message
  bridge.send({ type: 'failure', message })
}

/**
 * 判断是否允许交互与活动播放。
 * @returns 当前页面是否为可活动的 dsh-pet。
 */
function active(): boolean {
  return (
    !!snapshot &&
    snapshot.config.petId === 'dsh-pet' &&
    snapshot.config.mode === 'pet' &&
    !snapshot.error &&
    !snapshot.config.paused &&
    !document.hidden &&
    !disposed
  )
}

/**
 * 根据实际动作提交可抚摸状态，透明命中始终使用当前画面掩码。
 * @returns 无返回值。
 */
function publishFrame(): void {
  const allowed = active() && !gesture && !shortFeedback && player.action === 'idle'
  const index = allowed ? 0 : 1
  canvas.dataset.frame = String(index)
  bridge.send({ type: 'frame', index })
}

/**
 * 绘制原始透明帧，并以最多每秒十次更新真实 alpha 命中。
 * @returns 无返回值。
 */
function draw(): void {
  cancelAnimationFrame(raf)
  raf = 0
  if (disposed || document.hidden || canvas.hidden || !player.video) return
  try {
    // 保留完整原画幅，沙漏、睡眠文字及挥手边缘不能被命中框裁掉。
    context.clearRect(0, 0, canvas.width, canvas.height)
    context.drawImage(player.video, 0, 0, canvas.width, canvas.height)
    // VP9 alpha 背景可能含接近透明的量化噪声；使用与命中掩码相同阈值消除矩形底色。
    const frame = context.getImageData(0, 0, canvas.width, canvas.height)
    let cleaned = false
    for (let index = 3; index < frame.data.length; index += 4) {
      if (frame.data[index] > 0 && frame.data[index] <= 16) {
        frame.data[index] = 0
        cleaned = true
      }
    }
    if (cleaned) context.putImageData(frame, 0, 0)
    canvas.dataset.ready = 'true'
    const now = performance.now()
    if (now - lastMask >= 100) {
      maskContext.clearRect(0, 0, 48, 64)
      maskContext.drawImage(canvas, 0, 0, 48, 64)
      const pixels = maskContext.getImageData(0, 0, 48, 64).data
      const mask = new Uint8Array(48 * 64)
      for (let i = 0; i < mask.length; i++) mask[i] = pixels[i * 4 + 3] > 16 ? 1 : 0
      bridge.masks([mask], 48, 64)
      publishFrame()
      lastMask = now
    }
  } catch {
    fail('蓝色大肥鱼视频绘制失败')
    return
  }
  if (active()) raf = requestAnimationFrame(draw)
}

/**
 * 在双缓冲已完成切换时公布实际动作并绘制首帧。
 * @param action 已提交动作。
 * @returns 无返回值。
 */
function mediaChanged(action: DshAction): void {
  canvas.dataset.action = action
  lastMask = -Infinity
  draw()
}

/**
 * 从真实非循环结束信号完成咖啡循环或释放短反馈。
 * @param action 实际结束的动作。
 * @returns 无返回值。
 */
function mediaEnded(action: DshAction): void {
  if (action === 'result' && coffee) {
    const finished = coffee
    coffee = null
    completedCoffee = `${finished.cycle}:${finished.drink}`
    bridge.send({ type: 'coffeeFinished', cycle: finished.cycle, drink: finished.drink })
  }
  shortFeedback = false
  canvas.dataset.natural = ''
  applyIdleState(idleState)
}

/**
 * 保留宿主咖啡代号，重复快照不得重放已完成的一杯。
 * @param state 宿主空闲状态。
 * @returns 无返回值。
 */
function applyIdleState(state: PetIdleState): void {
  idleState = state
  canvas.dataset.drink = String(state.drink)
  if (!active() || gesture || shortFeedback) return
  const key = `${state.cycle}:${state.drink}`
  if (state.action === 'coffee' && key !== completedCoffee) {
    const restart = !coffee || coffee.cycle !== state.cycle || coffee.drink !== state.drink
    coffee = { ...state }
    player.select('result', false, restart)
  } else {
    coffee = null
    player.select(state.action === 'sleeping' ? 'sleeping' : 'idle')
  }
}

/**
 * 清除气泡和短动作标记，避免隐藏或暂停后重新出现旧反馈。
 * @returns 无返回值。
 */
function clearFeedback(): void {
  clearTimeout(bubbleTimer)
  clearTimeout(feedbackTimer)
  bubble.hidden = true
  bubble.textContent = ''
  canvas.dataset.natural = ''
  shortFeedback = false
}

/**
 * 释放按压、原生拖拽和未交付单击，调用方决定是否冻结当前画面。
 * @returns 无返回值。
 */
function cancelInput(): void {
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
 * 清除短反馈与输入，并在允许播放时回到宿主空闲状态。
 * @returns 无返回值。
 */
function resetInput(): void {
  const interrupted = shortFeedback || !!gesture
  resetOnResume ||= interrupted
  clearFeedback()
  cancelInput()
  // 普通咖啡暂停保留播放代号与进度；仅输入或短反馈打断时废弃。
  if (interrupted) coffee = null
  if (active()) {
    resetOnResume = false
    applyIdleState(idleState)
  }
  publishFrame()
}

/**
 * 仅响应主进程从真实行为确认的自然事件。
 * @param kind 自然事件。
 * @returns 无返回值。
 */
function natural(kind: PetNaturalEvent): void {
  if (!active() || (gesture && (kind !== 'wake' || gesture.dragging))) return
  clearFeedback()
  coffee = null
  shortFeedback = true
  canvas.dataset.natural = kind
  canvas.dataset.naturalCount = String(Number(canvas.dataset.naturalCount || 0) + 1)
  player.select(
    kind === 'stroke' ? 'success' : kind === 'settle' ? 'waiting' : 'waving',
    false,
    true
  )
  // 短反馈有明确上限，即便素材异常未发 ended 也释放动作优先权。
  feedbackTimer = setTimeout(finishFeedback, 6000)
  publishFrame()
}

/**
 * 释放已结束或达到期限的短反馈动作。
 * @returns 无返回值。
 */
function finishFeedback(): void {
  shortFeedback = false
  canvas.dataset.natural = ''
  applyIdleState(idleState)
}

/**
 * 以纯文本展示宿主已提取的台词，按 Unicode 字符限制长度。
 * @param line 受控互动台词。
 * @returns 无返回值。
 */
function reaction(line: PetUtterance): void {
  if (!active() || gesture) return
  clearFeedback()
  coffee = null
  shortFeedback = true
  bubble.textContent = Array.from(line.text).slice(0, 60).join('')
  bubble.hidden = !bubble.textContent
  canvas.dataset.reaction = line.emotion
  player.select(
    line.action === 'coffee' ? 'result' : line.action === 'waving' ? 'waving' : 'waiting',
    false,
    true
  )
  bubbleTimer = setTimeout(clearBubble, 5000)
  feedbackTimer = setTimeout(finishFeedback, 6000)
  publishFrame()
}

/**
 * 清除台词展示但不打断尚未完成的视频动作。
 * @returns 无返回值。
 */
function clearBubble(): void {
  bubble.hidden = true
  bubble.textContent = ''
}

/**
 * 应用最新宿主配置和独立文字区布局，暂停冻结视频同时取消输入和短反馈。
 * @param next 最新快照。
 * @returns 无返回值。
 */
function applySnapshot(next: PetSnapshot): void {
  snapshotRevision++
  const recovering = !!snapshot?.error && !next.error
  snapshot = next
  canvas.dataset.paused = String(next.config.paused)
  const petMode = next.config.mode === 'pet' && next.config.petId === 'dsh-pet' && !next.error
  // 球模式与媒体降级仍占用完整球窗口，不保留宠物文字区。
  surface.classList.toggle('pet-mode', petMode)
  canvas.hidden = !petMode
  ball.hidden = petMode
  letter.textContent = next.letter || 'Z'
  if (!active()) resetInput()
  player.setPaused(!active())
  // 解码故障后的同名动作也必须重载，不能复用已经损坏的视频。
  if (recovering && petMode) {
    delete canvas.dataset.error
    player.select('idle', true, true)
  }
  // 暂停启动仍需要加载首个静帧，不能留下透明空窗口。
  if (!player.video && next.config.petId === 'dsh-pet' && !next.error) player.select('idle')
  if (active() && resetOnResume) {
    resetOnResume = false
    player.select('idle')
  }
  applyIdleState(next.idle)
  draw()
}

/**
 * 建立真实指针手势，先释放短反馈以保证用户动作优先。
 * @param event 指针按下事件。
 * @returns 无返回值。
 */
function pointerDown(event: PointerEvent): void {
  if (event.button !== 0 || !snapshot || document.hidden) return
  clearFeedback()
  coffee = null
  if (active()) player.select('idle')
  bridge.send({ type: 'press', active: true })
  gesture = { pointer: event.pointerId, x: event.screenX, y: event.screenY, dragging: false }
  surface.setPointerCapture(event.pointerId)
  publishFrame()
}

/**
 * 只在达到移动阈值后启动原生拖拽，避免点击误移窗。
 * @param event 指针移动事件。
 * @returns 无返回值。
 */
function pointerMove(event: PointerEvent): void {
  if (!gesture || event.pointerId !== gesture.pointer || gesture.dragging) return
  if (Math.hypot(event.screenX - gesture.x, event.screenY - gesture.y) <= 5) return
  // 按压唤醒可能先启动短反馈，拖拽取得优先权时必须一并释放。
  clearFeedback()
  coffee = null
  gesture.dragging = true
  clicks.cancel()
  bridge.send({ type: 'dragStart', x: gesture.x, y: gesture.y })
  if (active()) player.select('dragging')
}

/**
 * 交付单击并播放一次挥手。
 * @returns 无返回值。
 */
function singleClick(): void {
  if (active()) {
    shortFeedback = true
    player.select('waving', false, true)
  }
  bridge.send({ type: 'click' })
}

/**
 * 双击只交付打开主窗口意图。
 * @returns 无返回值。
 */
function doubleClick(): void {
  bridge.send({ type: 'doubleClick' })
}

/**
 * 松开手势并仲裁点击，拖动结束不会触发单击。
 * @param event 指针松开事件。
 * @returns 无返回值。
 */
function pointerUp(event: PointerEvent): void {
  if (!gesture || gesture.pointer !== event.pointerId) return
  const dragged = gesture.dragging
  gesture = null
  bridge.send({ type: 'press', active: false })
  if (surface.hasPointerCapture(event.pointerId)) surface.releasePointerCapture(event.pointerId)
  if (dragged) {
    bridge.send({ type: 'dragEnd' })
    applyIdleState(idleState)
  } else clicks.click(singleClick, doubleClick)
  publishFrame()
}

/**
 * 取消仍未结束的捕获；正常松开不重置已交付点击。
 * @returns 无返回值。
 */
function lostCapture(): void {
  if (gesture) resetInput()
}

/**
 * 通过宿主原生菜单保留设置入口。
 * @param event 右键事件。
 * @returns 无返回值。
 */
function contextMenu(event: MouseEvent): void {
  event.preventDefault()
  resetInput()
  bridge.send({ type: 'contextMenu' })
}

/**
 * 文件拖入优先于待交付点击和自然装饰。
 * @param event 系统文件拖入事件。
 * @returns 无返回值。
 */
function dragOver(event: DragEvent): void {
  event.preventDefault()
  resetInput()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  bridge.send({ type: 'fileHover', active: true })
  surface.classList.add('file-hover')
}

/**
 * 离开投递目标时释放文件悬停。
 * @returns 无返回值。
 */
function dragLeave(): void {
  surface.classList.remove('file-hover')
  bridge.send({ type: 'fileHover', active: false })
}

/**
 * 仅通过受控 bridge 投递真实 File 对象。
 * @param event 系统文件投递事件。
 * @returns 无返回值。
 */
function drop(event: DragEvent): void {
  event.preventDefault()
  resetInput()
  if (event.dataTransfer) bridge.drop(Array.from(event.dataTransfer.files))
}

/**
 * 隐藏时取消输入、反馈与刷新，恢复时应用最新空闲状态。
 * @returns 无返回值。
 */
function visibility(): void {
  cancelAnimationFrame(raf)
  if (document.hidden) resetInput()
  player.setPaused(!active())
  if (active()) {
    resetOnResume = false
    applyIdleState(idleState)
    draw()
  }
}

/**
 * 失焦只中止未结束的按压或拖动。
 * @returns 无返回值。
 */
function blur(): void {
  if (gesture) resetInput()
}

const options = { signal: lifetime.signal }
surface.addEventListener('pointerdown', pointerDown, options)
surface.addEventListener('pointermove', pointerMove, options)
surface.addEventListener('pointerup', pointerUp, options)
surface.addEventListener('pointercancel', resetInput, options)
surface.addEventListener('lostpointercapture', lostCapture, options)
surface.addEventListener('contextmenu', contextMenu, options)
surface.addEventListener('dragover', dragOver, options)
surface.addEventListener('dragleave', dragLeave, options)
surface.addEventListener('drop', drop, options)
window.addEventListener('blur', blur, options)
document.addEventListener('visibilitychange', visibility, options)
const subscriptions = [
  bridge.onSnapshot(applySnapshot),
  bridge.onIdle(applyIdleState),
  bridge.onNatural(natural),
  bridge.onReaction(reaction),
  bridge.onInputReset(resetInput)
]

/**
 * 释放所有页面监听、媒体、异步时钟和宿主订阅。
 * @returns 无返回值。
 */
function cleanup(): void {
  disposed = true
  cancelInput()
  clearFeedback()
  cancelAnimationFrame(raf)
  lifetime.abort()
  for (const unsubscribe of subscriptions) unsubscribe()
  player.dispose()
}
window.addEventListener('beforeunload', cleanup, { once: true })
const readyRevision = snapshotRevision
/**
 * 仅应用尚未被订阅快照取代的初始状态。
 * @param initial 初始宿主快照。
 * @returns 无返回值。
 */
function ready(initial: PetSnapshot): void {
  if (!disposed && snapshotRevision === readyRevision) applySnapshot(initial)
}
/**
 * 公开初始化失败，避免未处理 Promise 拒绝。
 * @returns 无返回值。
 */
function readyFailed(): void {
  fail('蓝色大肥鱼配置读取失败')
}
void bridge.ready().then(ready, readyFailed)
