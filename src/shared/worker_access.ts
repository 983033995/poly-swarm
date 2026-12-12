import type { WorkerInputs } from "../core/worker_inputs.js";
/** Public receipt. No queries, repository paths or excerpt text go in the shared report. */
export interface WorkerAccessSummary {
  personal: string[];
  requiredFiles: number;
  hostLookups: number;
  suppliedExcerpts: number;
  availableOnRequest: number;
}
export function describeWorkerAccess(inputs: WorkerInputs): WorkerAccessSummary {
  return {personal: inputs.requires ?? [], requiredFiles: inputs.required_files?.length ?? 0,
    hostLookups: inputs.lookups?.length ?? 0, suppliedExcerpts: inputs.sources?.length ?? 0,
    availableOnRequest: inputs.on_request?.length ?? 0};
}
const labels: Record<string,string> = {git_read:"读 Git",directory_list:"列目录",text_search:"检索文本",workspace_write:"写入工作区",workspace_shell:"运行工作区命令"};
export function accessDescription(v:WorkerAccessSummary, english=false):string {
  return [
    v.personal.length && (english ? "Employee must perform: " + v.personal.join(", ") : "须本人执行：" + v.personal.map(op=>labels[op] ?? op).join("、")),
    v.requiredFiles && (english ? `Required files: ${v.requiredFiles}` : `必读文件 ${v.requiredFiles} 个`),
    v.hostLookups && (english ? `Host Git lookups: ${v.hostLookups}` : `宿主 Git 代查 ${v.hostLookups} 项`),
    v.suppliedExcerpts && (english ? `Supplied excerpts: ${v.suppliedExcerpts}` : `已配原文 ${v.suppliedExcerpts} 段`),
    v.availableOnRequest && (english ? `Materials on request: ${v.availableOnRequest}` : `可申请补证 ${v.availableOnRequest} 项`),
  ].filter(Boolean).join(" · ");
}
