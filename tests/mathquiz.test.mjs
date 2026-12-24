import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQuiz, practiceQuestion, QUIZ_DEFAULTS } from '../js/mathquiz.js';

// Recognize the new problems by the expression a student sees and solve it independently.
function solveChallenge(level, text) {
  if (level === 'easy') {
    const missing = text.match(/^(\d+) \+ □ = (\d+)$/);
    if (missing) {
      const answer = Number(missing[2]) - Number(missing[1]);
      assert.ok(answer >= 1 && answer <= 9);
      return ['missing', answer];
    }
    const sum = text.match(/^(\d{2}) \+ (\d) = \?$/);
    if (sum && sum[1] % 10 + Number(sum[2]) >= 10) {
      const answer = Number(sum[1]) + Number(sum[2]);
      assert.ok(answer < 50);
      return ['carry', answer];
    }
  } else {
    const product = text.match(/^(\d) × (\d) − (\d) = \?$/);
    if (product) return ['multiply', product[1] * product[2] - product[3]];
    const division = text.match(/^(\d+) ÷ (\d) \+ (\d) = \?$/);
    if (division) {
      assert.equal(division[1] % division[2], 0);
      return ['divide', division[1] / division[2] + Number(division[3])];
    }
  }
}

for (const level of ['easy', 'normal']) {
  test(level + ' includes one short challenge in the last three of five questions', t => {
    let seed = 12345;
    t.mock.method(Math, 'random', () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32));
    const variants = new Set();
    for (let count = 1; count <= 10; count++) {
      for (let turn = 0; turn < 50; turn++) {
        const quiz = buildQuiz(level, count);
        assert.equal(quiz.length, count);
        assert.equal(new Set(quiz.map(q => q.text)).size, count);
        let challenges = 0;
        quiz.forEach((q, i) => {
          assert.notEqual(q.choices[0], q.choices[1]);
          if (i >= 2 && quiz[i - 1].answer === quiz[i - 2].answer) assert.notEqual(q.answer, quiz[i - 1].answer);
          const solution = solveChallenge(level, q.text);
          if (!solution) return;
          const [variant, answer] = solution;
          variants.add(variant);
          challenges++;
          if (count >= 5) assert.ok(i % 5 >= 2);
          assert.ok(Number.isInteger(answer) && answer > 0);
          assert.equal(q.choices[q.answer], String(answer));
          assert.ok(q.explain.endsWith('= ' + answer));
        });
        if (count === 5 || count === 10) assert.equal(challenges, count / 5);
      }
    }
    assert.deepEqual([...variants].sort(), level === 'easy' ? ['carry', 'missing'] : ['divide', 'multiply']);
  });
}

test('practice, timing and middle-school rounds stay separate from elementary challenges', () => {
  assert.equal(practiceQuestion().text, '1 + 1 = ?');
  assert.equal(QUIZ_DEFAULTS.questionCount, 5);
  assert.equal(QUIZ_DEFAULTS.timeLimitSec, 10);
  for (const q of buildQuiz('hard', 10)) {
    assert.equal(solveChallenge('easy', q.text), undefined);
    assert.equal(solveChallenge('normal', q.text), undefined);
  }
});
