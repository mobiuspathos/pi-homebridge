import { GoogleSelfHostedPlatform } from './homebridge/platform.js'
import { PLATFORM_NAME, PLUGIN_NAME, type HomebridgeAPI } from './homebridge/types.js'

export { PLATFORM_NAME, PLUGIN_NAME, GoogleSelfHostedPlatform }

export default (api: HomebridgeAPI): void => {
  api.registerPlatform(PLATFORM_NAME, GoogleSelfHostedPlatform)
}
