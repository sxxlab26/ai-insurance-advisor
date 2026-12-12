/**
 * 前端等待与错误提示（纯函数，无 React 依赖，便于测试）。
 *
 * 边界：这里只决定「给用户看什么话」，不判断分析是否成功，也不参与任何业务逻辑。
 * 文案与实际状态严格对应：超时就是超时，网络错误就是网络错误，不混为一谈。
 */

/**
 * 前端请求上限。比后端预算（210s）略长：
 * 让后端自己的可读错误先返回，前端超时只作为「后端彻底无响应」的最后兜底。
 */
export const CLIENT_TIMEOUT_MS = 240_000;

/** 错误码 → 用户可读说明（后端已给出中文兜底文案，这里只做更具体的补充） */
export const ERROR_HINT: Record<string, string> = {
  upstream_timeout: '模型响应超时，这次分析没有完成。可以过一会儿再重试。',
  upstream_rate_limited: '模型服务当前请求较多，请等几十秒再试。',
  upstream_auth: '服务端的模型凭据异常，暂时无法分析，请联系维护者。',
  server_misconfigured: '服务端的模型配置不完整，暂时无法分析，请联系维护者。',
  upstream_network: '与模型服务的连接中断了，请检查网络后重试。',
  upstream_error: '模型服务返回了错误，可以稍后重试。',
  upstream_invalid_output: '模型返回的内容无法解析，可以重试一次。',
  analysis_budget_exceeded: '这次分析用时超过了单次请求上限，已经停止。可以重试，或把描述写短一些。',
  internal_error: '分析过程中出现内部错误，可以重试。',
  invalid_request: '提交的内容不完整，请返回首页重新填写。',
};

/** 已知错误码用专门文案，未知错误码回退到调用方给的兜底文案 */
export function describeFailure(code: string | undefined, fallback: string): string {
  if (code && ERROR_HINT[code]) return ERROR_HINT[code];
  return fallback;
}

/**
 * 等待时长 → 提示文案。
 * 只是按秒数估算的安抚性提示，不代表后端真实阶段进度（页面上也如此标注）。
 */
export function waitingHint(elapsed: number): string {
  if (elapsed < 30) return '正在整理你描述的信息：识别需求、已有保障与关注点。';
  if (elapsed < 60) return '正在分析保障情况：核对已有保障、判断值得关注的方向。';
  return '分析仍在进行：模型响应比平时慢一些，请不要刷新或重复提交。';
}
