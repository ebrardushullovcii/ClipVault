// Linting gives the same result from the repo root as from ui/. The rules live
// in ui/eslint.config.mjs; this file only says that they apply to the ui folder.
import uiConfig from './ui/eslint.config.mjs'

export default uiConfig.map(entry => ({ ...entry, basePath: 'ui' }))
