/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type -- Electron 直接运行 CommonJS，返回契约使用 JSDoc。 */
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildSync } = require(
  require.resolve('esbuild', { paths: [path.dirname(require.resolve('vite/package.json'))] })
)

const root = path.resolve(__dirname, '..')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cai-pet-art-'))
app.setPath('userData', scratch)
app.disableHardwareAcceleration()

/**
 * 用生产绘制函数生成兼容图集，运行在隔离的源码 Electron，不启动真实应用或数据库。
 * @returns {Promise<void>} 装配结束后关闭自身窗口并退出。
 * @throws {Error} 打包、绘制或写入失败时抛错。
 */
async function assemble() {
  let win
  try {
    const bundle = buildSync({
      entryPoints: [path.join(root, 'src/renderer/src/desktopPet/rig.ts')],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'PetRig',
      platform: 'browser'
    }).outputFiles[0].text
    const png = fs
      .readFileSync(path.join(root, 'src/renderer/src/desktopPet/assets/parts.png'))
      .toString('base64')
    win = new BrowserWindow({
      show: false,
      width: 1536,
      height: 1536,
      webPreferences: { contextIsolation: true, sandbox: true }
    })
    await win.loadURL('data:text/html,<html><body></body></html>')
    await win.webContents.executeJavaScript(bundle)
    const encoded = await win.webContents.executeJavaScript(`(/**
     * 在隔离画布上逐帧装配，保证每格使用相同的抗锯齿原点。
     * @returns {Promise<{atlas:string,review:string}>} 图集与背景对照 PNG 的 base64 数据。
     */ async () => {
      const image = new Image(); image.src = 'data:image/png;base64,${png}'; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width=1536; canvas.height=1536;
      const ctx=canvas.getContext('2d');
      const cell=document.createElement('canvas'); cell.width=192; cell.height=256; const cellCtx=cell.getContext('2d');
      const actions=['idle','running-right','running-left','waving','coffee','sleeping'];
      /**
       * 生成八帧的固定采样时刻。
       * @param {number} interval 每帧采样间隔。
       * @returns {number[]} 八个时刻。
       */
      function timesAt(interval) {
        const times=[];
        for(let i=0;i<8;i++) times.push(i*interval);
        return times;
      }
      const times=[[0,4800,4850,4900,4950,5000,0,0],timesAt(100),timesAt(100),timesAt(1400/7),timesAt(2400/7),timesAt(400)];
      for(let row=0;row<6;row++) for(let col=0;col<8;col++) {cellCtx.clearRect(0,0,192,256);PetRig.drawPetRig(cellCtx,image,{action:actions[row],elapsed:times[row][col]});ctx.drawImage(cell,col*192,row*256);}
      const review=document.createElement('canvas'); review.width=1152; review.height=768;
      const reviewCtx=review.getContext('2d');
      // 两种桌面背景检查轮廓；第三行单独检查睡眠过渡，不能只验收端点。
      for(let row=0;row<3;row++) for(let col=0;col<6;col++) {
        reviewCtx.fillStyle=row===1?'#20252a':'#f5f7f5';
        reviewCtx.fillRect(col*192,row*256,192,256);
        cellCtx.clearRect(0,0,192,256);
        const state=row<2
          ? {action:actions[col],elapsed:col===3?600:col===4?1200:100}
          : {action:'sleeping',elapsed:col*84,sleepMix:col/5};
        PetRig.drawPetRig(cellCtx,image,state);
        reviewCtx.drawImage(cell,col*192,row*256);
      }
      return {atlas:canvas.toDataURL('image/png').split(',')[1],review:review.toDataURL('image/png').split(',')[1]};
    })()`)
    const destination = path.join(root, 'src/renderer/src/desktopPet/assets/atlas.png')
    fs.writeFileSync(destination, Buffer.from(encoded.atlas, 'base64'))
    if (process.argv.includes('--review')) {
      const reviewRoot = path.join(root, 'test-results/pet-redraw')
      fs.mkdirSync(reviewRoot, { recursive: true })
      fs.writeFileSync(
        path.join(reviewRoot, 'pose-review.png'),
        Buffer.from(encoded.review, 'base64')
      )
    }
    console.log(`Generated ${destination} from the production rig.`)
  } finally {
    win?.destroy()
    // 关闭本次隔离绘制进程；Chromium 数据仍可能被锁定，临时目录交由系统回收。
    app.quit()
  }
}

/**
 * 记录构建失败并使调用方获得非零退出状态。
 * @param {unknown} error 构建错误。
 * @returns {void} 无返回值。
 */
function fail(error) {
  console.error(error)
  app.exit(1)
}
app.whenReady().then(assemble).catch(fail)
