import assert from "node:assert/strict";
import { it } from "node:test";
import {
  renderDevelopmentPlan, type DevelopmentPlanOptions,
} from "../src/ui/development_plan.js";

const candidate = "a".repeat(40);
const options: DevelopmentPlanOptions = {
  draft: null, staff: [], loading: false, busy: false, dirty: false,
  readOnly: false, error: null, requestId: "fixture", evidence: "Ran the integration suite for this exact candidate.",
  receipt: {
    state: "running", run_id: "fixture", candidate_sha: candidate, target_branch: "main", base_sha: "b".repeat(40),
    verified: false, tasks: [], integration_reviews: [
      { id: "required", staff_id: "reviewer", scope: "End-to-end behavior", required: true, state: "waiting" },
    ],
  },
};

function actionButton(html: string, action: string) {
  return html.match(new RegExp(`<button[^>]*data-action="${action}"[^>]*>`))?.[0];
}

it("only enables candidate verification and confirmation at their respective review gates", () => {
  const before = renderDevelopmentPlan(options);
  const earlyVerification = actionButton(before, "dev-plan-verify");
  assert.ok(!earlyVerification || earlyVerification.includes("disabled"));
  assert.equal(actionButton(before, "dev-plan-confirm"), undefined);
  const rejected = { ...options.receipt!, integration_reviews: [
    { ...options.receipt!.integration_reviews![0]!, state: "failed" },
  ] };
  const afterRejection = renderDevelopmentPlan({ ...options, receipt: rejected });
  assert.equal(actionButton(afterRejection, "dev-plan-advance-review"), undefined);
  assert.equal(actionButton(afterRejection, "dev-plan-confirm"), undefined);

  const receipt = { ...options.receipt!, integration_reviews: [
    { ...options.receipt!.integration_reviews![0]!, state: "passed" },
  ] };
  const afterReview = renderDevelopmentPlan({ ...options, receipt });
  assert.ok(actionButton(afterReview, "dev-plan-verify"));
  assert.ok(!actionButton(afterReview, "dev-plan-verify")?.includes("disabled"));
  assert.equal(actionButton(afterReview, "dev-plan-confirm"), undefined);

  const ready = { ...receipt, state: "ready", verified: true };
  const afterVerification = renderDevelopmentPlan({ ...options, receipt: ready });
  assert.ok(actionButton(afterVerification, "dev-plan-confirm"));
  assert.ok(!actionButton(afterVerification, "dev-plan-confirm")?.includes("disabled"));
  assert.match(afterVerification, new RegExp(candidate));
  const historical = actionButton(renderDevelopmentPlan({ ...options, receipt: ready, readOnly: true }), "dev-plan-confirm");
  assert.ok(!historical || historical.includes("disabled"));
});
