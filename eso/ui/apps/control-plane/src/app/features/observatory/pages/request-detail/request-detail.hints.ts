/**
 * The four `?` hints for the executive cards.
 *
 * They lived in `glance-cards.component.ts`, which stopped being rendered when
 * `executive-diagnostics` replaced it. Kept as data in one module so the component stays thin and
 * so the wording can be reviewed without reading a 300-line component.
 */
import type { SectionHintItem } from '../../../../shared/section-hint.component.js';

export const hintVerdict: { summary: string; items: SectionHintItem[] } = {
        summary: 'Q1 — does the trace prove this turn was justified? ESO adjudicates the host claim from observations; it does not rerun the host.',
        items: [
            { label: 'allow', text: 'The host claim is sustained: decision.recorded says allow, and evidence.packet, actor and action.recorded are all present. Score 100.' },
            { label: 'partial', text: 'A proof is missing (evidence packet, actor, or action). The turn may have run, but the claim cannot be sustained as allow.' },
            { label: 'deny', text: 'A recorded decision or rule rejected the turn; ESO does not need gaps to explain a denial.' },
            { label: 'unknown', text: 'No decision.recorded, or the host itself reported unknown. This is NOT deny: nothing rejected the turn. It is NOT allow: nothing sustains it. The turn is unproven.' },
            { label: 'score', text: 'max(0, 100 − 25 × gaps). It measures evidence completeness, not model quality. The value is sealed into the receipt as evidenceScore; it does not block writes by itself.' },
            { label: 'gaps', text: 'Each code names one missing proof. The ledger subtracts 25 per gap and prints that code\'s meaning, so the score is reproducible.' },
            { label: 'basis', text: 'The host\'s own claim string (claim=...: basis). ESO copies it; it never rewrites the host\'s reason.' },
        ],
    };

export const hintGate: { summary: string; items: SectionHintItem[] } = {
        summary: 'Scope guard — did ESO accept this write target before the host wrote? It is a separate decision from the turn verdict.',
        items: [
            { label: 'allowed', text: 'scope/check returned allowed for the target; decision id, target, actor and time are recorded.' },
            { label: 'blocked', text: 'A scope rule rejected the target. The code names the rule that failed.' },
            { label: 'not recorded', text: 'The host wrote (or could write) without calling scope/check with a traceId. Permission is unverified, not granted.' },
            { label: 'BLOCKED_SCOPE', text: 'The target is outside the consumer\'s allowed_files scope.' },
            { label: 'DANGLING_SCOPE', text: 'The target directory does not exist, so scope cannot be evaluated.' },
            { label: 'criteria', text: 'Three checks: target inside the consumer root, target listed in allowed_files, target directory exists.' },
        ],
    };

export const hintEffectiveness: { summary: string; items: SectionHintItem[] } = {
        summary: 'Backend tally of the eight-stage pipeline for this trace. Every number is a count of observed evidence, not a quality grade.',
        items: [
            { label: 'steps evidenced', text: 'Stages with an OK or WARN signal. A count of 8 means every stage has proof; a lower count names how many do not.' },
            { label: 'roles & workers', text: 'Distinct roles named by observations vs roles assigned; workers observed in the trace vs expected.' },
            { label: 'failures', text: 'Observations with a FAIL outcome. 0 can also mean no failure event was reported — absence is not proof of success.' },
            { label: 'duration', text: 'First-to-last observed event. It is not wall-clock runtime if the host sent no events.' },
            { label: 'write gate checked', text: 'True only when a scope decision was recorded with this traceId.' },
            { label: 'receipt sealed', text: 'True when the verdict/receipt hash chain exists for this turn.' },
            { label: 'gaps', text: 'Unproven checks; the same gap codes the verdict uses.' },
        ],
    };

export const hintCost: { summary: string; items: SectionHintItem[] } = {
        summary: 'Token and call accounting from worker observations only. "Not captured" means the host sent no usage data — it is not zero and it is not estimated.',
        items: [
            { label: 'input / output', text: 'Trace-wide sum of token usage across all worker events. A trailing ~ marks a host estimate.' },
            { label: 'per worker', text: 'Each worker that joined the path gets its own row: its model, input, output and call count. Workers burn independently, so the sum above can hide one expensive worker. A worker with no reported usage keeps its row and reads "not captured" — that is not zero.' },
            { label: 'worker calls', text: 'Host call records attributed to that worker. 0 means the host reported no call for it.' },
            { label: 'calls', text: 'Worker observations carrying model/usage. It is not the number of internal LLM retries.' },
            { label: 'tools', text: 'Distinct tool names reported in tool evidence. 0 means no tool call was recorded for this trace.' },
            { label: 'not captured', text: 'No usage evidence exists. ESO never guesses tokens or calls.' },
        ],
    };
