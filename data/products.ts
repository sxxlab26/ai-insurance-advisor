import type { Product } from '@/lib/types';

/**
 * 真实保险产品目录（Real Product Catalog）
 *
 * 数据来源为公开可检索的第三方保险测评 / 对比平台（谱蓝、慧择、沃保等），
 * 以及部分保司公开产品说明书。
 *
 * 数据真实性约定：
 * - 产品名称、承保公司、险种、结构性形态（如「20年保证续保」「一年期」）为
 *   多个公开来源一致确认的事实。
 * - 所有具体数字（保费金额、保额数字、赔付比例、条款原文）未经官方条款核实，
 *   一律标记「待补充」，不把第三方测评的参考值当作确定事实。
 * - 多数产品的 `sourceVerified` 为 false（尚未对照官方条款逐项核实）；仅少数已核验关键来源的产品为 true。
 *
 * 公开资料整理的真实保险产品目录；部分产品字段仍待进一步核验，不构成保险购买建议。
 */

export const PRODUCT_DISCLAIMER =
  '公开资料整理的真实保险产品目录，部分产品字段仍待进一步核验，不构成保险购买建议。';

const PENDING_AMOUNT = '待补充（具体保额数字以官方条款为准）';
const PENDING_PREMIUM = '待补充（具体费率以官方条款为准）';
const PENDING_CLAUSES: string[] = ['待补充（条款原文以官方条款为准）'];
const PENDING_EXCLUSIONS: string[] = ['具体免责内容以官方条款为准'];

const PRODUCT_NOTE = PRODUCT_DISCLAIMER;

export const products: Product[] = [
  // ───────────────────────── 寿险（定期寿险） ─────────────────────────
  {
    id: 'term-life-huagui-damai-2026a',
    name: '华贵大麦2026A款',
    insurer: '华贵人寿',
    insuranceType: '寿险',
    termOptions: '定期（具体保障年限以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '身故 / 全残保障',
      '可附加失能收入损失保障（失能期间按月给付）',
      '猝死额外赔付为可选责任',
    ],
    targetProfile: '高负债、高房贷的一线城市家庭经济支柱',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '最高保额在同类中较高（据公开测评，一线城市上限更高）',
      '可附加失能收入损失保障',
      '健康告知相对宽松',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '高保额档位可能仅限一线城市，具体以条款为准',
      '主要解决身故/全残导致的家庭经济责任风险，不覆盖疾病治疗或医疗费用报销需求。',
    ],
    source: 'https://www.pulanbx.com/other/232225.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },
  {
    id: 'term-life-hetai-qingtianzhu-12',
    name: '和泰擎天柱12号泰然一生版',
    insurer: '和泰人寿',
    insuranceType: '寿险',
    termOptions: '定期（具体保障年限以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '身故 / 全残保障',
      '猝死额外赔付（据公开测评）',
      '家庭守护类责任（据公开测评）',
    ],
    targetProfile: '预算有限、追求高杠杆的年轻家庭支柱',
    exclusions: ['据公开测评免责条款较少，具体内容以官方条款为准'],
    differentiators: [
      '极致性价比，保费在同类中较低（据公开测评）',
      '免责条款较少（据公开测评）',
      '健康告知宽松（据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '「极致性价比」为公开测评结论，具体费率以条款为准',
      '主要解决身故/全残导致的家庭经济责任风险，不覆盖疾病治疗或医疗费用报销需求。',
    ],
    source: 'https://www.pulanbx.com/other/232225.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },
  {
    id: 'term-life-zhongyi-qingtianzhu-12',
    name: '中意擎天柱12号一生中意版',
    insurer: '中意人寿',
    insuranceType: '寿险',
    termOptions: '定期（具体保障年限以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '身故 / 全残保障',
      '家庭守护金（夫妻同场意外可获额外赔付，据公开测评）',
      '汽车自燃额外赔付（据公开测评）',
    ],
    targetProfile: '偏好大品牌、重视服务的家庭',
    exclusions: ['据公开测评含酒驾 / 无证驾驶类免责，具体内容以官方条款为准'],
    differentiators: [
      '大品牌合资公司（中石油 + 意大利忠利合资），风险评级较高',
      '含家庭守护金等特色责任',
      '保费在同类中相对较高（据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '家庭守护金等责任的具体给付条件以条款为准',
      '主要解决身故/全残导致的家庭经济责任风险，不覆盖疾病治疗或医疗费用报销需求。',
    ],
    ageRange: { min: 18, max: 60 },
    // 官方 PDF（generalichina.com）实际标题为「中意守护挚爱 2.0 定期寿险（互联网专属）」，
    // 与「擎天柱12号一生中意版」的名称对应关系待人工确认，故 sourceVerified 置 false、不填 productUrl。
    source: 'https://gcweb.generalichina.com/u/cms/www/202508/26092112z38i.pdf',
    sourceVerified: false,
    note: `${PRODUCT_NOTE} 官方来源 PDF 实际标题为「中意守护挚爱 2.0 定期寿险（互联网专属）」，与本产品名称对应关系待人工确认。`,
  },

  // ───────────────────────── 重疾险 ─────────────────────────
  {
    id: 'critical-fosun-darwin-12',
    name: '达尔文12号',
    insurer: '复星联合健康',
    insuranceType: '重疾险',
    termOptions: '保终身或定期（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '重疾单次赔付（可选多次赔付）',
      '中症 / 轻症多次赔付，中轻症无分组',
      '重疾赔付后中轻症继续保障',
      '意外导致重疾可额外赔付（据公开测评）',
      '自带被保人豁免',
    ],
    targetProfile: '家庭经济支柱、追求全面省心保障者',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '家庭责任导向：顶梁柱关爱金（有未成年子女 / 高龄父母确诊癌症可额外赔付）',
      '意外致重疾额外赔付',
      '中轻症无分组限制',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '意外 / 关爱金等责任的具体给付条件以条款为准',
      '主要解决重大疾病导致的收入损失与康复费用风险，不直接报销住院医疗费用（医疗费用需由医疗险覆盖）。',
    ],
    source: 'https://m.huize.com/study/detail-512636.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },
  {
    id: 'critical-junlong-super-mary-15-2025',
    name: '超级玛丽15号2025版',
    insurer: '君龙人寿',
    insuranceType: '重疾险',
    termOptions: '保终身或定期（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '重疾单次赔付（可选多次赔付）',
      '中症 / 轻症赔付',
      '基础责任含肺结节切除赔付（非恶性 / 原位癌，据公开测评）',
      '确诊肺癌可获额外赔付（据公开测评）',
    ],
    targetProfile: '有肺 / 甲状腺 / 乳腺结节等健康告知困扰者、年轻家庭支柱',
    exclusions: [
      '中症 / 轻症存在分组限制（据公开测评）',
      '被保人豁免需单独附加（据公开测评）',
    ],
    differentiators: [
      '结节 / 癌症人群友好',
      '核保宽松（肺 / 甲状腺 / 乳腺结节有机会承保，据公开测评）',
      '年轻人群重疾额外赔付力度较大',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '核保放宽政策有时间限制（据公开测评截至2026年3月31日），以官方最新规则为准',
      '主要解决重大疾病导致的收入损失与康复费用风险，不直接报销住院医疗费用（医疗费用需由医疗险覆盖）。',
    ],
    source: 'https://m.huize.com/study/detail-512636.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },
  {
    id: 'critical-kunlun-guardian-3',
    name: '守卫者3号焕新版',
    insurer: '昆仑健康',
    insuranceType: '重疾险',
    termOptions: '保终身（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '重疾不分组多次赔付（赔2次）',
      '中症 / 轻症多次赔付',
      '可选三大高发疾病医疗津贴（癌症 / 急性心梗 / 脑中风后遗症）',
      '特定年龄前首次重疾额外赔付（据公开测评）',
    ],
    targetProfile: '追求多次赔付全面保障、有心血管家族史、预算充足者',
    exclusions: ['重疾二次赔付存在间隔期（据公开测评）', '具体免责内容以官方条款为准'],
    differentiators: [
      '多次赔付不分组，二次重疾获赔概率更高',
      '高发疾病持续治疗津贴',
      '保费相对单次赔付更高',
      '核保宽松（甲状腺 / 乳腺结节可投，据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '多次赔付型，保费相对单次赔付更高',
      '主要解决重大疾病导致的收入损失与康复费用风险，不直接报销住院医疗费用（医疗费用需由医疗险覆盖）。',
    ],
    source: 'https://m.huize.com/study/detail-454071.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },

  // ───────────────────────── 医疗险（百万医疗） ─────────────────────────
  {
    id: 'medical-pingan-eshengbao-longterm',
    name: '平安e生保·长期医疗',
    insurer: '平安健康',
    insuranceType: '医疗险',
    termOptions: '长期（20年保证续保）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '一般医疗 + 重疾医疗保障',
      '20年保证续保',
      '含特定药品保障',
      '住院前后门急诊费用保障',
    ],
    targetProfile: '偏好大品牌与线下服务、追求稳定续保者',
    exclusions: [
      '投保年龄上限相对较低（据公开测评）',
      '具体免责内容以官方条款为准',
    ],
    differentiators: [
      '大品牌、线下网点服务',
      '20年保证续保',
      '住院前后门急诊保障天数较短（据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '保费相对偏高（据公开测评）',
      '主要用于医疗费用报销，不提供重疾/身故的收入损失或给付保障。',
    ],
    source: 'https://www.pulanbx.com/hydt/229954.html',
    sourceVerified: false,
    // 官方产品详情/投保页（平安健康保险商城），已核验含「平安e生保长期医疗」20年保证续保
    productUrl: 'https://health.pingan.com/health_new/insurance-mall/detail-AM100001056',
    note: PRODUCT_NOTE,
  },
  {
    id: 'medical-zhongan-zunxiang-esheng-2026',
    name: '众安尊享e生2026版',
    insurer: '众安保险',
    insuranceType: '医疗险',
    termOptions: '一年期（非保证续保）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '一般医疗 + 重疾医疗保障',
      '特定药品保障（据公开测评种类较多，含 CAR-T）',
      '康复医疗保障（据公开测评）',
    ],
    targetProfile: '偏好互联网投保、看重特药与灵活保障者',
    exclusions: ['一年期非保证续保', '具体免责内容以官方条款为准'],
    differentiators: [
      '网销产品、投保流程便捷',
      '投保年龄上限较宽（据公开测评）',
      '特药种类较多',
      '非保证续保的一年期产品',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '一年期非保证续保，续保存在不确定性',
      '主要用于医疗费用报销，不提供重疾/身故的收入损失或给付保障。',
    ],
    ageRange: { min: 0, max: 70 },
    source: 'https://ihealth.zhongan.com/imc/gt?promotionId=2058588&goodsId=2052589&tenantFrom=za-health',
    sourceVerified: true,
    // 官方产品详情页（众安保险），已实际打开核实为「尊享e生·百万医疗保险2026版」
    productUrl: 'https://m.zhongan.com/gp/91114707',
    note: PRODUCT_NOTE,
  },
  {
    id: 'medical-taipingyang-landaoyi',
    name: '蓝医保（太保长期医疗）',
    insurer: '太平洋健康',
    insuranceType: '医疗险',
    termOptions: '长期（20年保证续保）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '一般医疗 + 重疾医疗保障',
      '20年保证续保',
      '院外药保障',
      '特需医疗（可选附加）',
    ],
    targetProfile: '追求长期稳定保障与外购药灵活性的家庭',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '20年保证续保',
      '院外药覆盖灵活（据公开测评不限清单）',
      '特需医疗可选附加',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '特需医疗需额外附加（据公开测评）',
      '本产品为费率可调型长期医疗险，保证续保期间内费率可能调整。',
      '主要用于医疗费用报销，不提供重疾/身故的收入损失或给付保障。',
    ],
    ageRange: { min: 0, max: 55 },
    source: 'https://h-h5api.cpic.com.cn/product/MM20P2AI/SODS0002-groupweb/',
    sourceVerified: true,
    // 官方产品 H5（太平洋健康/太保），已实际打开核实为「蓝医保·长期医疗险保险产品组合」
    productUrl: 'https://h-h5api.cpic.com.cn/product/MM20P2AI/SODS0002-groupweb/',
    note: PRODUCT_NOTE,
  },

  // ───────────────────────── 意外险 ─────────────────────────
  {
    id: 'accident-picc-dahujia-6',
    name: '人保大护甲6号（旗舰版）',
    insurer: '人保财险',
    insuranceType: '意外险',
    termOptions: '一年期（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '意外身故 / 伤残保障',
      '意外医疗保障',
      '猝死保障',
      '住院津贴、救护车费用等',
      '扩展高风险运动（据公开测评）',
    ],
    targetProfile: '18–55岁成人、常参与高风险运动者',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '成人综合意外、保额较高',
      '意外医疗报销范围较广',
      '扩展高风险运动',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '高风险运动扩展责任的具体范围以条款为准',
      '仅覆盖意外导致的伤害风险，不覆盖疾病类保障。',
    ],
    source: 'https://news.vobao.com/article/1131811294787469064.shtml',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },
  {
    id: 'accident-cpic-xiaomifeng-5',
    name: '太平洋小蜜蜂5号综合意外险',
    insurer: '太平洋产险',
    insuranceType: '意外险',
    termOptions: '一年期（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '意外身故 / 伤残保障',
      '交通意外额外赔付（海陆空）',
      '意外医疗保障',
      '住院津贴',
    ],
    targetProfile: '经常乘坐交通出行的成人',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '交通意外保额高（据公开测评海陆空可达千万级）',
      '节假日网约车额外赔付（据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '交通意外高保额的具体额度以条款为准',
      '仅覆盖意外导致的伤害风险，不覆盖疾病类保障。',
    ],
    source: 'https://news.vobao.com/article/1131811294787469064.shtml',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },
  {
    id: 'accident-pingan-xiaowantong-6',
    name: '平安小顽童6号（少儿）',
    insurer: '平安产险',
    insuranceType: '意外险',
    termOptions: '一年期（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '少儿意外身故 / 伤残保障',
      '意外医疗（报销范围广）',
      '意外住院津贴（寒暑假翻倍，据公开测评）',
    ],
    targetProfile: '未成年人（少儿）',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '少儿专属',
      '意外住院津贴、寒暑假翻倍（据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '少儿专属，具体适用年龄以条款为准',
      '仅覆盖意外导致的伤害风险，不覆盖疾病类保障。',
    ],
    source: 'https://news.vobao.com/article/1131811294787469064.shtml',
    sourceVerified: false,
    note: PRODUCT_NOTE,
  },

  // ───────────────────────── 年金险（养老年金） ─────────────────────────
  {
    id: 'annuity-taiping-eyangtiannian',
    name: 'e养添年优享版',
    insurer: '太平人寿',
    insuranceType: '年金险',
    termOptions: '终身领取（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '养老年金按月 / 年领取',
      '保证领取25年',
      '领取至百岁（据公开测评）',
    ],
    targetProfile: '为长辈配置养老金、追求确定领取者',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '保证领取年限长（25年）',
      '高龄可投（据公开测评最高74岁）',
      '领取后现金价值下降较快（纪律性强）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '领取后现金价值下降较快，退保价值较低',
      '主要提供养老现金流，不提供身故/重疾/医疗等风险保障。',
    ],
    source: 'https://m.huize.com/study/detail-477346.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
    comparison: {
      paymentMethods: ['待补充（具体以官方条款为准）'],
      paymentTerm: '待补充（具体以官方条款为准）',
      startAge: '待补充（据公开测评最高74岁可投，具体起领年龄以条款为准）',
      receiveMethod: '待补充（具体以官方条款为准）',
      guaranteedPayoutYears: '保证领取25年（据公开测评）',
      cashValue: '领取后现金价值下降较快（据公开测评）',
      pensionCashFlow: '领取至百岁，确定性高（据公开测评）',
    },
  },
  {
    id: 'annuity-dajia-huxuan-2025',
    name: '大家慧选2025',
    insurer: '大家养老',
    insuranceType: '年金险',
    termOptions: '终身领取（领取至106岁，据公开测评）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '养老年金按月 / 年领取',
      '计划一保证领取20年、计划二不保证领取',
    ],
    targetProfile: '追求更高领取金额（尤其男性）、高现价灵活性者',
    exclusions: ['计划二不保证领取（据公开测评）', '具体免责内容以官方条款为准'],
    differentiators: [
      '领取金额在同类中较高（据公开测评，男性优势明显）',
      '现金价值持续较久',
      '领取前可变更计划（据公开测评）',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '计划二不保证领取，身故保障较弱',
      '主要提供养老现金流，不提供身故/重疾/医疗等风险保障。',
    ],
    source: 'https://m.huize.com/study/detail-477346.html',
    sourceVerified: false,
    note: PRODUCT_NOTE,
    comparison: {
      paymentMethods: ['待补充（具体以官方条款为准）'],
      paymentTerm: '待补充（具体以官方条款为准）',
      startAge: '待补充（具体以官方条款为准）',
      receiveMethod: '待补充（具体以官方条款为准）',
      guaranteedPayoutYears: '计划一保证领取20年；计划二不保证领取（据公开测评）',
      cashValue: '现金价值持续较久，90岁后归零（据公开测评）',
      pensionCashFlow: '领取至106岁；领取金额较高，男性优势明显（据公开测评）',
    },
  },
  {
    id: 'annuity-zhonghe-jinshengyouyue',
    name: '金生有约臻享版',
    insurer: '中荷人寿',
    insuranceType: '年金险',
    termOptions: '终身领取或保至85岁定期版（具体以官方条款为准）',
    coverageAmount: PENDING_AMOUNT,
    premiumRange: PENDING_PREMIUM,
    coverageHighlights: [
      '养老年金终身领取或保至85岁定期版',
      '保证领取至80岁',
      '定期版满期一次性领取满期金（据公开测评）',
    ],
    targetProfile: '追求领取与身故保障平衡者、偏好定期养老金者',
    exclusions: PENDING_EXCLUSIONS,
    differentiators: [
      '「领取金额倒推保费」的独特设计逻辑',
      '领取与身故保障平衡',
      '风险评级较高（AAA，据公开测评）',
      '有终身版与定期版可选',
    ],
    clauses: PENDING_CLAUSES,
    riskNotes: [
      '「领取金额倒推保费」的购买逻辑需结合个人情况理解',
      '主要提供养老现金流，不提供身故/重疾/医疗等风险保障。',
    ],
    ageRange: { min: 0, max: 64 },
    // 官方索引显示臻享版说明书为 DAT.pdf，现有 EPB.pdf 对应关系待人工确认；
    // DAT.pdf 尚未直接打开核实，故不填 productUrl、sourceVerified 置 false。
    source: 'http://www.bob-cardif.com/_upload/products_all/shuomingshu/EPB.pdf',
    sourceVerified: false,
    note: `${PRODUCT_NOTE} 现有 source（EPB.pdf）与臻享版说明书（DAT.pdf）的对应关系待人工确认，暂未核实。`,
    comparison: {
      paymentMethods: ['待补充（具体以官方条款为准）'],
      paymentTerm: '待补充（具体以官方条款为准）',
      startAge: '待补充（具体以官方条款为准）',
      receiveMethod: '待补充（具体以官方条款为准）',
      guaranteedPayoutYears: '保证领取至80岁（据公开测评）',
      cashValue: '待补充（具体以官方条款为准）',
      pensionCashFlow: '终身领取或保至85岁定期版；定期版满期一次性领取满期金（据公开测评）',
    },
  },
];
