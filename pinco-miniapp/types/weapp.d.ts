/// <reference types="miniprogram-api-typings" />

import '@tarojs/components/types/Button'
import '@tarojs/taro'

// WeChat supports these native attributes and optional recorder cleanup calls.
// Keep runtime guards for host versions which do not expose the cleanup methods.
declare module '@tarojs/components/types/Button' {
  interface ButtonProps {
    ariaRole?: string
    ariaLabel?: string
  }
}
declare module '@tarojs/taro' {
  interface RecorderManager {
    offStart?(): void
    offError?(): void
    offStop?(): void
  }
}
