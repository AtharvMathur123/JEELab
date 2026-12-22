import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ANSWER_OPTION_KEYS,
  haveRepeatedAnswerLetter,
  isAllOptionsCorrectLayout,
  rollTargetAnswerLayout,
} from '../src/llm/provider.js';
import { buildChemistryDepthInstructions } from '../src/llm/quality-rubric.js';
import { validateQuestionStructure } from '../src/stage4/structural-validator.js';
import { createMockQuestionDraft } from './helpers/mock-factories.js';

const options = ANSWER_OPTION_KEYS.map((key) => ({ key, text: `Statement ${key}` }));

function paragraph(answers: Array<string | string[]>) {
  return createMockQuestionDraft({
    question_type: 'paragraph',
    options: {
      stem: 'Shared passage.',
      sub_questions: answers.map((ans, i) => ({
        id: `q${i + 1}`,
        prompt: `Sub-question ${i + 1}?`,
        question_type: Array.isArray(ans) ? 'multi_correct' : 'single_choice',
        options,
      })),
    },
    correct_answer: Object.fromEntries(answers.map((ans, i) => [`q${i + 1}`, ans])),
  } as Parameters<typeof createMockQuestionDraft>[0]);
}

const errorsFor = async (draft: unknown) =>
  (await validateQuestionStructure({ draft } as Parameters<typeof validateQuestionStructure>[0]))
    .errors.join('\n');

describe('answer-key checks', () => {
  it('never rolls all options correct, or one letter for a whole paragraph', () => {
    fc.assert(
      fc.property(fc.infiniteStream(fc.nat()), (stream) => {
        const randomIndex = (max: number) => stream.next().value % max;
        const multi = rollTargetAnswerLayout({ questionType: 'multi_correct', randomIndex });
        expect(isAllOptionsCorrectLayout(multi)).toBe(false);
        const para = rollTargetAnswerLayout({ questionType: 'paragraph', randomIndex });
        const keys = Object.values(para.targetSubQuestionKeys!);
        expect(keys).toHaveLength(3);
        expect(haveRepeatedAnswerLetter(keys)).toBe(false);
      }),
    );
  });

  it('blocks multi_correct questions with every option correct and allows three of four', async () => {
    const base = { question_type: 'multi_correct' as const, options };
    expect(
      await errorsFor(createMockQuestionDraft({ ...base, correct_answer: ['A', 'B', 'C', 'D'] })),
    ).toContain('every option marked correct');
    expect(
      await errorsFor(createMockQuestionDraft({ ...base, correct_answer: ['A', 'B', 'C'] })),
    ).not.toContain('every option marked correct');
  });

  it('blocks paragraphs whose three answers share a letter or whose sub-question is all-correct', async () => {
    expect(await errorsFor(paragraph(['B', 'B', 'B']))).toContain('answers are all "B"');
    expect(await errorsFor(paragraph(['B', 'B', 'C']))).not.toContain('answers are all');
    expect(await errorsFor(paragraph(['B', 'B']))).not.toContain('answers are all');
    expect(await errorsFor(paragraph(['A', ['A', 'B', 'C', 'D']]))).toContain(
      'every option marked correct',
    );
  });

  it('adds chemistry depth rules to chemistry branches only', () => {
    expect(buildChemistryDepthInstructions('physics')).toEqual([]);
    expect(buildChemistryDepthInstructions('math')).toEqual([]);
    for (const branch of ['organic_chem', 'inorganic_chem', 'physical_chem'] as const) {
      expect(buildChemistryDepthInstructions(branch).join('\n')).toContain('at least 2 concepts');
    }
  });
});
