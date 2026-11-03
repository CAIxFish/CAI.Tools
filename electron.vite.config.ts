import vue from '@vitejs/plugin-vue'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import svgLoader from 'vite-svg-loader'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import { execFileSync } from 'node:child_process'

const packageJson = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'))
const targetElectronVersion = packageJson.devDependencies.electron
const officialSyncServerUrl =
  process.env.ZTOOLS_OFFICIAL_SYNC_SERVER_URL?.trim() || 'https://z-tools.top'

const sharedDefines = {
  __ZTOOLS_OFFICIAL_SYNC_SERVER_URL__: JSON.stringify(officialSyncServerUrl)
}

function getPlatformUpdaterEntry(): string {
  const targetPlatform = process.env.ZTOOLS_TARGET_PLATFORM || process.platform
  if (targetPlatform === 'win32')
    return resolve(__dirname, 'src/main/api/platformUpdater/windows.ts')
  if (targetPlatform === 'darwin')
    return resolve(__dirname, 'src/main/api/platformUpdater/macos.ts')
  return resolve(__dirname, 'src/main/api/platformUpdater/disabled.ts')
}

export default defineConfig({
  main: {
    define: {
      __ZTOOLS_TARGET_ELECTRON_VERSION__: JSON.stringify(targetElectronVersion),
      ...sharedDefines
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared'),
        '@platform-updater': getPlatformUpdaterEntry()
      }
    },
    plugins: [
      externalizeDepsPlugin(),
      {
        name: 'build-complete-desktop-pet',
        /**
         * 源码构建前生成完整桌宠资源，使开发、E2E 与安装包使用同一产物。
         * @returns 无返回值。
         * @throws 桌宠资源构建失败时终止构建。
         */
        buildStart() {
          execFileSync(process.execPath, ['scripts/build-full-pet.mjs'], {
            cwd: __dirname,
            stdio: 'inherit',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
          })
        }
      }
    ],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts')
        }
      }
    }
  },
  preload: {
    define: sharedDefines,
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          'desktop-pet': resolve(__dirname, 'src/preload/desktop-pet.ts'),
          'desktop-pet-runner': resolve(__dirname, 'src/preload/desktop-pet-runner.ts'),
          'afdian-payment': resolve(__dirname, 'src/preload/afdian-payment.ts')
        }
      }
    }
  },
  renderer: {
    define: sharedDefines,
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [vue(), svgLoader()],
    server: {
      port: 5174,
      host: '127.0.0.1',
      open: false
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          'desktop-pet': resolve(__dirname, 'src/renderer/desktop-pet.html'),
          'dsh-pet': resolve(__dirname, 'src/renderer/dsh-pet.html'),
          'desktop-pet-runner': resolve(__dirname, 'src/renderer/desktop-pet-runner.html'),
          'detached-titlebar': resolve(__dirname, 'src/renderer/detached-titlebar.html'),
          'super-panel': resolve(__dirname, 'src/renderer/super-panel.html'),
          updater: resolve(__dirname, 'src/renderer/updater.html'),
          'legacy-import': resolve(__dirname, 'src/renderer/legacy-import.html'),
          'afdian-payment': resolve(__dirname, 'src/renderer/afdian-payment.html'),
          'accessibility-permission': resolve(
            __dirname,
            'src/renderer/accessibility-permission.html'
          )
        }
      }
    }
  }
})
