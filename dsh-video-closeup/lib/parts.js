/**
 * 部位表 —— 单一数据源。
 *
 * 之前这张表住在 `index.js` 里，于是 "脸部" 和 "face" 在覆盖率里会被算成
 * 两个不同部位；要统计"部位下限"就必须先归一。放在 lib 里，index / ledger
 * 共用同一份键，不会各说各的。
 *
 * `motion` 字段是本轮新增（问题清单第 6 条）：
 * 成人动画的核心手法是**软组织相对躯干的延迟运动**，静态描述（"轮廓""体态"）
 * 捕捉不到它。胸部/臀部/大腿三项必须写运动，且要和髋部比相位。
 */
export const PARTS = [
  { key: 'head', zh: ['头部'], hint: '发色、发型、发质、头饰/帽子/发饰、头部姿态' },
  { key: 'face', zh: ['脸部', '面部'], hint: '五官特征、脸型、肤色、妆容、表情、神态、视线方向、面部配饰' },
  { key: 'neck', zh: ['颈部'], hint: '颈部线条、喉结、肤色、颈饰/项链、衣领、颈部姿态' },
  { key: 'chest', zh: ['胸部'], hint: '轮廓、衣着覆盖、胸饰、领口设计、体态与呼吸起伏｜**运动：方向、幅度、相对髋部的相位**', motion: true },
  { key: 'shoulder', zh: ['肩部'], hint: '肩线、肩宽、肩型、肩饰、衣肩设计、裸露或覆盖、肩部姿态' },
  { key: 'abdomen', zh: ['腹部'], hint: '腹部线条、肚脐、腹肌、衣摆、腰带、体态、覆盖状态' },
  { key: 'back', zh: ['背部'], hint: '背部线条、肩胛骨、脊柱沟、背部装饰、衣物背面设计、姿态' },
  { key: 'waist', zh: ['腰部'], hint: '腰线、腰围、腰带、腰饰、衣腰剪裁、身体姿态' },
  { key: 'hip', zh: ['臀部'], hint: '轮廓、裤/裙剪裁、臀饰、体态、覆盖状态｜**运动：方向、幅度、相对髋部的相位**', motion: true },
  { key: 'upperarm', zh: ['上臂'], hint: '臂围、肌肉线条、袖口、臂饰、裸露或覆盖' },
  { key: 'elbow', zh: ['肘部'], hint: '轮廓、关节褶皱、弯曲角度、护肘、袖口关系' },
  { key: 'forearm', zh: ['前臂'], hint: '线条、肌肉轮廓、袖口、前臂饰品、动作角度' },
  { key: 'wrist', zh: ['手腕'], hint: '腕部线条、粗细、手表/手链/手镯、动作角度' },
  { key: 'hand', zh: ['手部', '手'], hint: '手型、手指、指甲、手势、手套、戒指、动作' },
  { key: 'thigh', zh: ['大腿'], hint: '线条、粗细、裤/裙剪裁、腿部装饰、姿态｜**运动：方向、幅度、相对髋部的相位**', motion: true },
  { key: 'knee', zh: ['膝部'], hint: '轮廓、关节褶皱、弯曲角度、护膝、裤口关系' },
  { key: 'calf', zh: ['小腿'], hint: '线条、肌肉轮廓、袜口、裤口、腿饰、姿态' },
  { key: 'ankle', zh: ['脚踝'], hint: '踝部线条、粗细、脚链、袜口、鞋口、姿态' },
  { key: 'foot', zh: ['足部', '脚部'], hint: '脚型、脚趾、鞋袜、足饰、站姿或步态' },
];

export const PART_TOTAL = PARTS.length;

/** 中文 / 英文 / 大小写 → 规范 key。认不出返回 null。 */
export function canonKey(nm) {
  const t = String(nm || '').trim().toLowerCase();
  if (!t) return null;
  for (const p of PARTS) {
    if (p.key === t || p.zh.includes(t)) return p.key;
    if (p.zh.some((z) => t.includes(z) || z.includes(t))) return p.key;
    if (t.includes(p.key)) return p.key;
  }
  return null;
}

/** key → 中文显示名 */
export function zhOf(key) {
  return PARTS.find((p) => p.key === key)?.zh[0] || key;
}

/** `[['head','头部'], hint]` 兼容旧格式（渲染筛选表用） */
export const CHECKLIST = PARTS.map((p) => [[p.key, ...p.zh], p.hint]);
