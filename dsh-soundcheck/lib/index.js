/**
 * dsh-soundcheck —— 官方形式适配层。
 *
 * 原包用运行时 `root.inject(['tools'], cb)` 注册资源；官方规范要求
 * `export const inject = ['tools']` 静态声明 + 在 apply 里直接注册。
 * 两种写法混用会让 loader 不调用 apply（实测：模块加载了但 apply 从不执行）。
 *
 * 这里不改上游代码，只用一个 Proxy 把 ctx.inject(...) 的语义翻译成
 * "依赖已就绪就立即执行"，其余能力原样透传。
 */
import { apply as innerApply } from './index.real.js'

export const name = 'dsh-soundcheck'

/** 只声明 tools；commands / webServer 是可选服务，缺了不该阻塞激活。 */
export const inject = ['tools']

function proxyFor(ctx) {
  const has = (dep) => {
    try {
      return typeof ctx.get === 'function' ? ctx.get(dep) != null : false
    } catch {
      return false
    }
  }

  return new Proxy(ctx, {
    get(target, key, receiver) {
      if (key === 'inject') {
        return (deps, cb) => {
          const missing = (Array.isArray(deps) ? deps : [deps]).filter((d) => !has(d))
          if (missing.length) return
          try {
            cb(target)
          } catch (e) {
            console.error('[dsh-soundcheck] inject callback failed:', e)
          }
        }
      }
      const value = Reflect.get(target, key, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

export function apply(ctx, config) {
  return innerApply(proxyFor(ctx), config)
}
