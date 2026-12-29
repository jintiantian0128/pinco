import Taro from '@tarojs/taro'

const DEVICE_KEY = 'pinco_device_id_v1'

const generateId = () => `device_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`

export const getDeviceId = () => {
  let deviceId = Taro.getStorageSync(DEVICE_KEY)
  if (!deviceId) {
    deviceId = generateId()
    Taro.setStorageSync(DEVICE_KEY, deviceId)
  }
  return deviceId as string
}

// Never attach the raw launch query, referrer or arbitrary scene values.
const pilotEntry = () => {
  let client_env = 'unknown'
  let pinco_src = 'unknown'
  if (process.env.TARO_ENV === 'weapp') {
    try {
      if (Taro.getAccountInfoSync?.().miniProgram?.envVersion === 'release') client_env = 'release'
    } catch { /* leave old runtimes unclassified */ }
    try {
      const query = Taro.getLaunchOptionsSync?.()?.query || {}
      const tag = query.pinco_src || decodeURIComponent(query.scene || '').replace(/^pinco_src=/, '')
      if (['xhs', 'woshipm', 'wechat', 'referral'].includes(tag)) pinco_src = tag
    } catch { /* malformed QR data must never block login */ }
  }
  return { client_env, pinco_src }
}

export const getBootstrapPayload = async () => {
  const device_id = getDeviceId()
  let code = ''
  try {
    if (process.env.TARO_ENV === 'weapp') {
      const result = await Taro.login()
      code = result.code || ''
    }
  } catch (error) {
    console.warn('[Session] login failed, fallback to device id only', error)
  }

  return {
    ...pilotEntry(),
    device_id,
    code,
    platform: process.env.TARO_ENV || 'unknown',
    nickname: ''
  }
}
