import type { AgentDecisionQuestion, AgentDecisionRequest, AgentDecisionResponseContent } from '../../src/shared/agent'
import { decisionContentProblem } from '../../src/shared/remote-chat'

/**
 * Filling in one structured question set, as data. Everything a form card decides - what counts as
 * answered, what a tap on an option does to a multi-select, whether "Other" outranks a chosen
 * value, and whether the whole set may be submitted yet - lives here, so the phone's rules can be
 * tested without a DOM and provably match the desktop's reading of the same request.
 *
 * The rules that are not obvious, and are the desktop's:
 *
 * - A question with a `customAnswerId` carries its free-text answer in a *sibling* field, and the
 *   two coexist: the adapter reads the text as the answer when no option is chosen, and as a note
 *   (single select) or an extra pick (multi-select) when one is.
 * - Answered means "has a value the agent can read": an empty string is not one, an empty
 *   multi-select is not one, and `false` is.
 * - Required questions gate submission; everything else may be left out. A set with nothing
 *   required is therefore submittable with nothing answered - an accept that says nothing, which
 *   is a different answer from "Skip" (a cancellation), exactly as on the desktop.
 */

export function initialDecisionAnswers(): AgentDecisionResponseContent {
  return {}
}

/** Whether this question has an answer the agent can act on - its own, or its "Other" field's. */
export function isQuestionAnswered(content: AgentDecisionResponseContent, question: AgentDecisionQuestion): boolean {
  const custom = question.customAnswerId ? content[question.customAnswerId] : undefined
  if (typeof custom === 'string' && custom.trim() !== '') return true
  const value = content[question.id]
  if (value === undefined) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  return true
}

export function answeredCount(request: AgentDecisionRequest, content: AgentDecisionResponseContent): number {
  return request.questions.filter((question) => isQuestionAnswered(content, question)).length
}

/** Selects (or, for a multi-select, toggles) one option, keeping any "Other" text beside it. */
export function chooseOption(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  value: string
): AgentDecisionResponseContent {
  if (!question.multiSelect) return { ...content, [question.id]: value }
  const selected = Array.isArray(content[question.id]) ? (content[question.id] as string[]) : []
  return {
    ...content,
    [question.id]: selected.includes(value) ? selected.filter((entry) => entry !== value) : [...selected, value]
  }
}

export function isOptionSelected(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  value: string
): boolean {
  const answer = content[question.id]
  return Array.isArray(answer) ? answer.includes(value) : answer === value
}

/**
 * Sets a typed value. An emptied field is *removed* rather than stored as an empty string: the
 * agent asked which fields were answered, and a blank one is not an answer to be transmitted.
 */
export function setTextAnswer(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  text: string
): AgentDecisionResponseContent {
  const next = { ...content }
  if (text === '') delete next[question.id]
  else next[question.id] = text
  return next
}

export function setNumberAnswer(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  raw: string
): AgentDecisionResponseContent {
  const next = { ...content }
  const value = Number(raw)
  if (raw.trim() === '' || !Number.isFinite(value)) delete next[question.id]
  else next[question.id] = value
  return next
}

export function setBooleanAnswer(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  value: boolean
): AgentDecisionResponseContent {
  return { ...content, [question.id]: value }
}

/** Writes the "Other" field, which sits beside this question's chosen option. */
export function setCustomAnswer(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  text: string
): AgentDecisionResponseContent {
  if (!question.customAnswerId) return content
  const next = { ...content }
  if (text.trim() === '') delete next[question.customAnswerId]
  else next[question.customAnswerId] = text
  return next
}

/**
 * What a typed field shows. A controlled input needs a string, and the answer it holds is not one
 * (a number, or nothing at all), so the conversion is stated here with the rest of the form's
 * rules rather than inline in JSX where it could not be tested.
 */
export function answerFieldText(content: AgentDecisionResponseContent, question: AgentDecisionQuestion): string {
  const value = content[question.id]
  if (typeof value === 'string') return value
  return typeof value === 'number' ? String(value) : ''
}

export function isBooleanAnswer(
  content: AgentDecisionResponseContent,
  question: AgentDecisionQuestion,
  value: boolean
): boolean {
  return content[question.id] === value
}

/**
 * Whether answering this question also answers "what next". A single-value choice does - it is one
 * tap, one decision, and the reader should land on the next question - while a multi-select must
 * not, because the reader is still adding to it.
 */
export function advancesOnAnswer(question: AgentDecisionQuestion): boolean {
  return !question.multiSelect
}

export function customAnswerText(content: AgentDecisionResponseContent, question: AgentDecisionQuestion): string {
  const value = question.customAnswerId ? content[question.customAnswerId] : undefined
  return typeof value === 'string' ? value : ''
}

/**
 * Why this answer cannot be submitted yet, or null. One place so the button and its hint cannot
 * disagree, and the wire-level bounds are the shared contract's own - the host would refuse an
 * over-large answer in exactly these words.
 */
export function submitDecisionProblem(
  request: AgentDecisionRequest,
  content: AgentDecisionResponseContent
): string | null {
  const remaining = request.questions.filter(
    (question) => question.required && !isQuestionAnswered(content, question)
  ).length
  if (remaining > 0) return `${remaining} required answer${remaining === 1 ? '' : 's'} remaining.`
  return decisionContentProblem(content)
}

/** What this question holds, in one line, for a form whose answers are folded away; '' when nothing. */
export function answerSummary(content: AgentDecisionResponseContent, question: AgentDecisionQuestion): string {
  const value = content[question.id]
  const custom = customAnswerText(content, question).trim()
  const chosen =
    typeof value === 'boolean'
      ? [value ? 'Yes' : 'No']
      : (Array.isArray(value) ? value : value === undefined ? [] : [value])
          .map((item) => question.options.find((option) => option.value === item)?.label ?? String(item).trim())
          .filter((label) => label !== '')
  return [chosen.length > 0 ? `Selected: ${chosen.join(', ')}` : '', custom === '' ? '' : `Other: ${custom}`]
    .filter((part) => part !== '')
    .join(' · ')
}
