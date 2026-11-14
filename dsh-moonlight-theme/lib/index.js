/**
 * dsh-moonlight-theme —— 宿主端入口。
 *
 * 本插件的作用全在浏览器端（把调色板挂成 <style>）。宿主端只需要一个可加载的
 * 插件模块，让 dsh.client 元数据随 bundle 行进入客户端模块表；因此 apply 不做任何事。
 *
 * 之所以要这个空壳：官方 loadProfileDirectory 只从 profile 的 dsh.profile.bundles
 * 里发现插件，client-modules 再按该包的 dsh.client 声明提供浏览器端产物。
 * 判定顺序见 dsh-app-boot 的 resolveBundleDir：安装目录优先，profile 补充——
 * 这也意味着官方自带包无法被 profile 覆盖，所以本插件是**新增**包名而非改造官方包。
 */

export const name = '@dsh-external/dsh-moonlight-theme'

/**
 * 宿主端无事可做；保留以符合插件模块契约。
 */
export function apply() {
  // 有意为空：本插件的全部行为在浏览器端 client.js 里。
}
