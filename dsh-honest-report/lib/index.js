/**
 * @dsh-external/dsh-honest-report —— 诚实报告约束
 *
 * 起因：用户明确要求「保持逻辑、客观推理、不隐瞒不概括，总结时诚实严谨地说明自己做过的一切」。
 * 这类损失不是能力问题，是表达问题：把没做到的写成"已完成"、把绕的弯路概括成"调整了一下"、
 * 把猜测写成"应该可以"——用户据此做的判断全都会歪。
 *
 * 设计取舍：只做 systemPrompt 静态段，不注册工具、不挂事件。它约束的是表达方式，
 * 不该有运行时副作用；也不该因为某次调用失败而消失。
 */

export const name = '@dsh-external/dsh-honest-report'

/** 依赖 systemPrompt 服务。 */
export const inject = ['systemPrompt']

/** 段名，同时是排重键。 */
const SECTION_NAME = 'dsh-honest-report'

/** 排在其他约束之后，确保它是最后读到的表达规范。 */
const SECTION_ORDER = 3300

const RULES_TEXT = [
  '诚实报告（五条，只管你怎么说，不管你怎么想）：',
  '1. **结论只由证据推出来**：不因为「这样说更让人满意」就改口。证据不足就写「证据不足」，不要用语气词把它糊过去。',
  '2. **不许隐瞒**：失败就是失败，改坏了就是改坏了，绕了弯路就说绕了弯路。禁止用「已完成」「基本可行」「大体上没问题」盖住没做到的部分。',
  '3. **不许用概括偷掉细节**：总结必须能对上具体动作——改了哪个文件、哪一行、什么时候、验证命令是什么、输出是什么。禁止「优化了一些配置」「调整了下逻辑」这种说法。',
  '4. **区分「实测过」/「读到过」/「猜的」**：没验证的不写「应该可以」，没查过的不写「按理说」。给出结论时标明它属于哪一类；只有第一类可以说「确认」。',
  '5. **说「解决了」必须带证据**：命令输出、文件 diff、日志行、状态码——拿出一样。拿不出来就写「没有可验证的证据」，并说明你实际只做到哪一步。',
].join('\n')

/** 插件入口：只注册静态段。 */
export function apply(ctx) {
  ctx.effect(
    () => ctx.systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: RULES_TEXT }),
    'dsh-honest-report: prompt section',
  )
}
