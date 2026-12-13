import type { WorkerInputs } from "../core/worker_inputs.js";
import { esc } from "./markdown.js";

export interface StepMaterialDraft {
  files?: string; personalSearch?: boolean; literal?: string;
  repo?: string; commit?: string; path?: string; firstLine?: string; text?: string;
}
export function stepMaterialInputs(drafts:Record<string,StepMaterialDraft>, enabled:readonly string[]) {
  const result: Record<string,WorkerInputs> = {};
  for (const step of enabled) {
    const d=drafts[step]; if (!d) continue;
    const v:WorkerInputs={};
    const files=d.files?.split("\n").map(s=>s.trim()).filter(Boolean);
    if (files?.length) v.required_files=files;
    if (d.personalSearch || d.literal?.trim()) {
      v.requires=["text_search"];
      if (d.literal?.trim()) v.operation_scope={text_search:{literal:d.literal.trim()}};
    }
    if (d.repo || d.commit || d.path || d.text || d.firstLine) {
      const first=Number(d.firstLine || 1);
      if (!d.repo?.trim() || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(d.commit?.trim() ?? "") ||
        !d.path?.trim() || !d.text?.trim() || !Number.isSafeInteger(first) || first<1)
        throw new Error(`请补齐步骤 ${step} 的仓库、完整提交号、路径、有效起始行和原文。`);
      v.sources=[{repo:d.repo.trim(),commit:d.commit!.trim(),path:d.path.trim(),first_line:first,text:d.text}];
    }
    if (Object.keys(v).length) result[step]=v;
  }
  return result;
}
export function renderStepMaterialEditor(step:string, draft:StepMaterialDraft, en:boolean, allowSearch = true) {
  const t=(cn:string,english:string)=>en?english:cn;
  const input=(field:Exclude<keyof StepMaterialDraft,"personalSearch">, label:string, area=false)=>
    `<label>${label}${area ? `<textarea data-evidence-step="${esc(step)}" data-evidence-field="${field}" rows="2">${esc(draft[field]??"")}</textarea>` :
      `<input data-evidence-step="${esc(step)}" data-evidence-field="${field}" value="${esc(draft[field]??"")}">`}</label>`;
  return `<details class="dwf-private-materials"><summary>${t("本步骤的取证方式","Evidence for this step")}</summary>
  <p>${t("只随本次启动发送给这一步，不存入团队模板。","Sent only to this step at launch; not saved to the team template.")}</p>
  ${input("files",t("负责人必读的工作区文件（每行一个相对路径）","Files the assignee needs (one relative path per line)"),true)}
  ${allowSearch || draft.personalSearch || draft.literal ? `<label><input type="checkbox" data-evidence-step="${esc(step)}" data-evidence-field="personalSearch" ${draft.personalSearch?"checked":""}>${t("必须由负责人亲自检索","Require a search by the assignee")}</label>
  ${input("literal",t("必须亲自检索的字面关键词（可选）","Exact text the assignee must search for (optional)"))}` :
    `<p>${t("本项审核不执行命令。可提供固定版本材料；本人检索请单独安排。", "This review runs no commands. Supply pinned material or schedule a separate personal search.")}</p>`}
  <fieldset><legend>${t("指定版本的源码片段（可选）","Source excerpt at a specific revision (optional)")}</legend>
  ${input("repo",t("仓库名","Repository"))}${input("commit",t("完整提交号","Full commit SHA"))}${input("path",t("文件相对路径","Relative path"))}
  ${input("firstLine",t("起始行（默认 1）","First line (defaults to 1)"))}${input("text",t("该版本的原文","Text at that revision"),true)}</fieldset></details>`;
}
